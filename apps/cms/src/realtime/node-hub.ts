/**
 * Node WebSocket hub — the Docker/self-hosted analog of the SiteRoom Durable
 * Object. It attaches a `ws` server to the existing Node HTTP server and drives
 * realtime sessions from the in-process realtime hub shared with the runtime's
 * `DockerRealtimeProvider` (so `runtime.realtime.publish()` reaches live WS
 * sessions on this process).
 *
 * Auth mirrors the Cloudflare route exactly: the client connects to
 * `/api/v1/realtime?ticket=<jwt>`, the ticket is verified here, and the session
 * principal (plane / userId / subjectId / channel allowlist) is derived from the
 * SIGNED ticket — never from the query string beyond the ticket itself.
 *
 * This module is Node-only (imports `ws` and `node:http`) and must never be
 * imported from the Cloudflare Workers bundle.
 */

import type { Server as HttpServer, IncomingMessage } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import { jwtVerify } from 'jose';
import { nanoid } from 'nanoid';
import {
  parseClientMessage,
  type PresenceEntry,
  type RealtimeEvent,
  type ServerMessage,
} from '@lumibase/contracts';
import type { RealtimeEventLike } from '@lumibase/runtime';
// Type-only, so nothing is emitted — but this module is Node-only anyway
// (dynamically imported by `serve.ts`).
import type { InProcessRealtimeHub, SiteReadyInfo } from '@lumibase/runtime/docker';
import { CLOSE_PERMISSIONS_CHANGED, PERMISSIONS_CHANGED_MESSAGE, canSubscribe, resolveDelivery } from './fan-out';
import { nextPresence, presenceEntries, visiblePresence, type PresenceState } from './presence';
import { CoEditRelay, isDocMessage } from './coedit-relay';
import { isRealtimeTicket } from './ticket';

const REALTIME_PATH = '/api/v1/realtime';
const HEARTBEAT_INTERVAL_MS = 30_000;
const IDLE_TIMEOUT_MS = 90_000;
const RATE_LIMIT_PER_SEC = 20;
/** How often a replica re-announces its presence snapshots to the others. */
const PRESENCE_REFRESH_MS = 30_000;
/** A remote snapshot not refreshed for 3 intervals is dropped (crashed replica). */
const PRESENCE_REMOTE_TTL_FACTOR = 3;
/** Upper bound on entries accepted from one remote snapshot. */
const PRESENCE_REMOTE_MAX_ENTRIES = 5_000;

type Plane = 'studio' | 'public';

/** Hub-to-hub presence messages (#354), carried by `hub.publishPeer`. */
type PresencePeerMessage =
  | { t: 'presence'; plane: Plane; entries: PresenceEntry[] }
  | { t: 'presence-sync' };

interface RemoteSnapshot {
  entries: PresenceEntry[];
  /** Entries without `lastSeen`, to tell a refresh from a change. */
  key: string;
  expiresAt: number;
}

interface NodeSession {
  ws: WebSocket;
  sessionId: string;
  presence: PresenceState;
  siteId: string;
  plane: 'studio' | 'public';
  userId?: string;
  subjectId?: string;
  subscriptions: Set<string>;
  filters: Map<string, Record<string, unknown>>;
  channels: Set<string>;
  allowedChannels: Set<string>;
  allowedCollections: Set<string>;
  /** Permission group + version from the ticket (#353). */
  group?: string;
  permVersion?: number;
  unsubscribeHub: () => void;
  lastPong: number;
  msgCount: number;
  msgWindowStart: number;
}

export interface NodeHubOptions {
  server: HttpServer;
  hub: InProcessRealtimeHub;
  jwtSecret: string;
  /**
   * Max concurrent sessions per public subject (multi-tab/device cap). A subject
   * exceeding this is rejected with WS close 1013 ("try again later"). 0 or
   * undefined disables the cap. Studio sessions are not limited here.
   */
  maxConnectionsPerSubject?: number;
  /**
   * Presence re-announce interval across replicas (ms). Remote snapshots expire
   * after 3 intervals without a refresh. Tests shorten it.
   */
  presenceRefreshIntervalMs?: number;
}

/**
 * Attach the realtime WebSocket server to a Node HTTP server. Returns a
 * `close()` to tear it down (used in tests).
 */
export function attachNodeRealtime(opts: NodeHubOptions): { close: () => void } {
  const { server, hub, jwtSecret } = opts;
  const maxPerSubject = opts.maxConnectionsPerSubject ?? 0;
  const secretKey = new TextEncoder().encode(jwtSecret);
  const wss = new WebSocketServer({ noServer: true });
  const sessions = new Set<NodeSession>();
  // Field co-editing (#854): updates are stored over HTTP, then relayed here.
  const coedit = new CoEditRelay<NodeSession>({
    siteIdOf: (s) => s.siteId,
    secret: () => secretKey,
    send: (s, data) => send(s.ws, data),
  });
  const presenceRefreshMs = opts.presenceRefreshIntervalMs ?? PRESENCE_REFRESH_MS;
  /**
   * Presence held by OTHER replicas (#354): site → plane → origin node →
   * snapshot. Empty when the hub has no cross-node transport.
   */
  const remotePresence = new Map<string, Map<Plane, Map<string, RemoteSnapshot>>>();
  /** One peer subscription per site with local sessions. */
  const peerSubs = new Map<string, { count: number; unsubscribe: () => void }>();

  /**
   * Ask the other replicas for their snapshots and offer ours. Sent when this
   * replica starts serving a site and again whenever the transport (re)gains
   * the site's channel, since a request sent before that may have been lost.
   */
  function syncPresence(siteId: string): void {
    const sync: PresencePeerMessage = { t: 'presence-sync' };
    hub.publishPeer(siteId, sync);
    for (const plane of ['studio', 'public'] as const) {
      if (localPeers(siteId, plane).length > 0) announcePresence(siteId, plane);
    }
  }

  /** Count live public sessions for a subject (per-site). */
  function subjectConnectionCount(siteId: string, subjectId: string): number {
    let n = 0;
    for (const s of sessions) {
      if (s.plane === 'public' && s.siteId === siteId && s.subjectId === subjectId) n++;
    }
    return n;
  }

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '', 'http://localhost');
    if (url.pathname !== REALTIME_PATH) return; // not ours — leave for others

    const ticket = url.searchParams.get('ticket');
    if (!ticket) {
      socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
      socket.destroy();
      return;
    }

    verifyTicket(ticket, secretKey)
      .then((principal) => {
        if (!principal) {
          socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
          socket.destroy();
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          acceptSession(ws, principal);
        });
      })
      .catch(() => {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
        socket.destroy();
      });
  });

  function acceptSession(ws: WebSocket, principal: TicketPrincipal): void {
    // Enforce the per-subject connection cap (public plane only).
    if (
      maxPerSubject > 0 &&
      principal.plane === 'public' &&
      principal.subjectId &&
      subjectConnectionCount(principal.siteId, principal.subjectId) >= maxPerSubject
    ) {
      send(ws, { type: 'error', code: 'TOO_MANY_CONNECTIONS', message: 'Connection limit reached' });
      try {
        ws.close(1013, 'too many connections');
      } catch {
        /* already closed */
      }
      return;
    }

    const session: NodeSession = {
      ws,
      sessionId: nanoid(12),
      presence: { userId: principal.userId, subjectId: principal.subjectId },
      siteId: principal.siteId,
      plane: principal.plane,
      userId: principal.userId,
      subjectId: principal.subjectId,
      subscriptions: new Set(),
      filters: new Map(),
      channels: new Set(),
      allowedChannels: new Set(principal.channels),
      allowedCollections: new Set(principal.collections),
      group: principal.group,
      permVersion: principal.permVersion,
      unsubscribeHub: () => {},
      lastPong: Date.now(),
      msgCount: 0,
      msgWindowStart: Date.now(),
    };

    // Deliver published events to this session via the shared in-process hub.
    session.unsubscribeHub = hub.subscribe(principal.siteId, (event: RealtimeEventLike) => {
      deliver(session, event as RealtimeEvent);
    });

    sessions.add(session);
    retainPeer(principal.siteId);
    send(ws, { type: 'welcome', sessionId: session.sessionId, plane: principal.plane });

    ws.on('message', (data) => onMessage(session, data.toString()));
    ws.on('close', () => teardown(session));
    ws.on('error', () => teardown(session));
    ws.on('pong', () => {
      session.lastPong = Date.now();
    });
  }

  function deliver(session: NodeSession, event: RealtimeEvent): void {
    if (event.doc) {
      coedit.deliver(event, [session]);
      return;
    }
    const delivery = resolveDelivery(event, {
      plane: session.plane,
      userId: session.userId,
      subjectId: session.subjectId,
      subscriptions: session.subscriptions,
      channels: session.channels,
      filters: session.filters,
      group: session.group,
      permVersion: session.permVersion,
    });
    if (delivery.kind === 'send') {
      send(session.ws, delivery.message);
    } else if (delivery.kind === 'stale') {
      // Permissions moved on since this session's ticket (#353): nothing is
      // delivered under the old group; the client reconnects with a new one.
      send(session.ws, PERMISSIONS_CHANGED_MESSAGE);
      try {
        session.ws.close(CLOSE_PERMISSIONS_CHANGED, 'permissions changed');
      } catch {
        /* already closed */
      }
      teardown(session);
    }
  }

  function onMessage(session: NodeSession, raw: string): void {
    const now = Date.now();
    if (now - session.msgWindowStart > 1000) {
      session.msgCount = 0;
      session.msgWindowStart = now;
    }
    if (++session.msgCount > RATE_LIMIT_PER_SEC) {
      send(session.ws, { type: 'error', code: 'RATE_LIMITED', message: 'Too many messages' });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      send(session.ws, { type: 'error', code: 'INVALID_JSON', message: 'Invalid JSON' });
      return;
    }
    const msg = parseClientMessage(parsed);
    if (!msg) {
      send(session.ws, { type: 'error', code: 'INVALID_MESSAGE', message: 'Unknown message' });
      return;
    }

    if (isDocMessage(msg)) {
      // The relay checks plane, grant and membership before it looks at any
      // other session, and then only at the document's members.
      void coedit.onMessage(session, msg);
      return;
    }

    switch (msg.type) {
      case 'subscribe':
        // Read-gate from the ticket allowlist, never trusted from the client
        // (mirrors the channel allowlist on `join`).
        if (!canSubscribe(session.allowedCollections, msg.collection)) {
          send(session.ws, {
            type: 'error',
            code: 'SUBSCRIBE_FORBIDDEN',
            message: `Not allowed to subscribe to collection: ${msg.collection}`,
          });
          break;
        }
        session.subscriptions.add(msg.collection);
        if (msg.filter) session.filters.set(msg.collection, msg.filter);
        else session.filters.delete(msg.collection);
        break;
      case 'unsubscribe':
        session.subscriptions.delete(msg.collection);
        session.filters.delete(msg.collection);
        break;
      case 'join':
        if (!session.allowedChannels.has(msg.channel)) {
          send(session.ws, {
            type: 'error',
            code: 'CHANNEL_FORBIDDEN',
            message: `Not allowed to join channel: ${msg.channel}`,
          });
          break;
        }
        session.channels.add(msg.channel);
        send(session.ws, { type: 'joined', channel: msg.channel });
        break;
      case 'leave':
        session.channels.delete(msg.channel);
        send(session.ws, { type: 'left', channel: msg.channel });
        break;
      case 'pong':
        session.lastPong = now;
        break;
      // Presence (#685): same rules as the Cloudflare SiteRoom, per site and
      // plane. With a cross-node transport the snapshot is shared with the
      // other replicas (#354); without one it covers this process only.
      case 'presence':
        session.presence = nextPresence(session.presence, msg, session, new Date(now));
        broadcastPresence(session.siteId, session.plane);
        break;
    }
  }

  function localPeers(siteId: string, plane: Plane): NodeSession[] {
    return [...sessions].filter((s) => s.siteId === siteId && s.plane === plane);
  }

  /** Share this replica's presence snapshot for a site/plane with the others. */
  function announcePresence(siteId: string, plane: Plane, entries?: PresenceEntry[]): void {
    const msg: PresencePeerMessage = {
      t: 'presence',
      plane,
      entries: entries ?? presenceEntries(localPeers(siteId, plane), plane),
    };
    hub.publishPeer(siteId, msg);
  }

  function remoteEntries(siteId: string, plane: Plane): PresenceEntry[] {
    const byOrigin = remotePresence.get(siteId)?.get(plane);
    if (!byOrigin) return [];
    const now = Date.now();
    const out: PresenceEntry[] = [];
    for (const snap of byOrigin.values()) if (snap.expiresAt > now) out.push(...snap.entries);
    return out;
  }

  /**
   * Send every same-site, same-plane session on this replica the presence it
   * may see — its own replica's sessions plus the other replicas' snapshots.
   * `announce` also publishes this replica's snapshot (after a local change).
   */
  function broadcastPresence(siteId: string, plane: Plane, announce = true): void {
    const peers = localPeers(siteId, plane);
    const local = presenceEntries(peers, plane);
    if (announce) announcePresence(siteId, plane, local);
    if (peers.length === 0) return;
    const users = [...local, ...remoteEntries(siteId, plane)];
    for (const peer of peers) {
      // Permission-aware on the RECEIVING replica: filtered by this session's
      // own ticket allowlist, whichever replica the entry came from.
      send(peer.ws, { type: 'presence', users: visiblePresence(users, peer.allowedCollections) });
    }
  }

  function onPeerMessage(siteId: string, message: unknown, origin: string): void {
    const m = message as { t?: unknown; plane?: unknown; entries?: unknown } | null;
    if (!m || typeof m !== 'object') return;
    if (m.t === 'presence-sync') {
      // A replica just started serving this site: tell it what we hold.
      for (const plane of ['studio', 'public'] as const) {
        if (localPeers(siteId, plane).length > 0) announcePresence(siteId, plane);
      }
      return;
    }
    if (m.t !== 'presence' || (m.plane !== 'studio' && m.plane !== 'public') || !Array.isArray(m.entries)) return;
    const plane: Plane = m.plane;
    const entries = (m.entries as unknown[]).filter(isPresenceEntryShape).slice(0, PRESENCE_REMOTE_MAX_ENTRIES);
    let byPlane = remotePresence.get(siteId);
    if (!byPlane) {
      byPlane = new Map();
      remotePresence.set(siteId, byPlane);
    }
    let byOrigin = byPlane.get(plane);
    if (!byOrigin) {
      byOrigin = new Map();
      byPlane.set(plane, byOrigin);
    }
    const prev = byOrigin.get(origin);
    const key = JSON.stringify(entries.map(({ lastSeen: _lastSeen, ...rest }) => rest));
    if (entries.length === 0) byOrigin.delete(origin);
    else byOrigin.set(origin, { entries, key, expiresAt: Date.now() + presenceRefreshMs * PRESENCE_REMOTE_TTL_FACTOR });
    const changed = (prev?.key ?? '[]') !== key;
    if (changed) broadcastPresence(siteId, plane, false);
  }

  function retainPeer(siteId: string): void {
    const sub = peerSubs.get(siteId);
    if (sub) {
      sub.count++;
      return;
    }
    const offPeer = hub.subscribePeer(siteId, (message, origin) => onPeerMessage(siteId, message, origin));
    const offReady = hub.onSiteReady(siteId, (info: SiteReadyInfo) => {
      if (info.resumed) sendResync(siteId);
      syncPresence(siteId);
    });
    peerSubs.set(siteId, {
      count: 1,
      unsubscribe: () => {
        offReady();
        offPeer();
      },
    });
    syncPresence(siteId);
  }

  /**
   * The cross-node link for this site was lost and is back (#354): events
   * published on other replicas in between were dropped (at-most-once, no
   * replay). Tell this replica's sessions of the site so clients refetch what
   * they display instead of silently showing stale data.
   */
  function sendResync(siteId: string): void {
    const msg: ServerMessage = { type: 'resync', reason: 'transport-reconnected' };
    for (const s of sessions) if (s.siteId === siteId) send(s.ws, msg);
  }

  function releasePeer(siteId: string): void {
    const sub = peerSubs.get(siteId);
    if (!sub) return;
    if (--sub.count > 0) return;
    sub.unsubscribe();
    peerSubs.delete(siteId);
    remotePresence.delete(siteId);
  }

  function teardown(session: NodeSession): void {
    session.unsubscribeHub();
    coedit.drop(session);
    const wasPresent = sessions.delete(session);
    try {
      session.ws.terminate();
    } catch {
      /* already closed */
    }
    // A closed or idle-dropped session leaves presence at once, so its focus
    // badges and soft locks clear for everyone (#685).
    if (wasPresent) {
      broadcastPresence(session.siteId, session.plane);
      releasePeer(session.siteId);
    }
  }

  // Heartbeat: ping every 30 s, disconnect sessions silent for 90 s.
  const heartbeat = setInterval(() => {
    const now = Date.now();
    for (const session of sessions) {
      if (now - session.lastPong > IDLE_TIMEOUT_MS) {
        teardown(session);
        continue;
      }
      try {
        session.ws.ping();
        send(session.ws, { type: 'ping' });
      } catch {
        teardown(session);
      }
    }
  }, HEARTBEAT_INTERVAL_MS);
  // Don't keep the process alive for the heartbeat alone.
  if (typeof heartbeat.unref === 'function') heartbeat.unref();

  // Presence refresh across replicas (#354): re-announce local snapshots so a
  // peer's copy never expires while we hold sessions, and drop the snapshots of
  // replicas that stopped refreshing (crashed or partitioned from Redis).
  const presenceRefresh = setInterval(() => {
    const now = Date.now();
    const live = new Set<string>();
    for (const s of sessions) live.add(`${s.plane}\u0000${s.siteId}`);
    for (const k of live) {
      const [plane, siteId] = k.split('\u0000') as [Plane, string];
      announcePresence(siteId, plane);
    }
    for (const [siteId, byPlane] of remotePresence) {
      for (const [plane, byOrigin] of byPlane) {
        let pruned = false;
        for (const [origin, snap] of byOrigin) {
          if (snap.expiresAt <= now) {
            byOrigin.delete(origin);
            pruned = true;
          }
        }
        if (pruned) broadcastPresence(siteId, plane, false);
      }
    }
  }, presenceRefreshMs);
  if (typeof presenceRefresh.unref === 'function') presenceRefresh.unref();

  return {
    close: () => {
      clearInterval(heartbeat);
      clearInterval(presenceRefresh);
      for (const session of sessions) teardown(session);
      wss.close();
    },
  };
}

// ─── Ticket verification ────────────────────────────────────────────────────

interface TicketPrincipal {
  siteId: string;
  plane: 'studio' | 'public';
  userId?: string;
  subjectId?: string;
  channels: string[];
  /** Collection read allowlist from the signed ticket ('*' = admin bypass). */
  collections: string[];
  /** Permission group + version from the signed ticket (#353). */
  group?: string;
  permVersion?: number;
}

async function verifyTicket(ticket: string, secretKey: Uint8Array): Promise<TicketPrincipal | null> {
  try {
    const { payload } = await jwtVerify(ticket, secretKey, { algorithms: ['HS256'] });
    const p = payload as Record<string, unknown>;
    // Only a realtime ticket opens a socket — not a doc grant, an access token
    // or any other JWT signed with the same secret.
    if (!isRealtimeTicket(p)) return null;
    const plane = p.plane === 'public' ? 'public' : 'studio';
    return {
      siteId: String(p.siteId ?? ''),
      plane,
      userId: plane === 'studio' ? String(p.userId ?? 'anon') : undefined,
      subjectId: plane === 'public' ? String(p.subjectId ?? '') : undefined,
      channels: Array.isArray(p.channels) ? (p.channels as string[]) : [],
      collections: Array.isArray(p.collections) ? (p.collections as string[]) : [],
      group: plane === 'studio' && typeof p.grp === 'string' && p.grp ? p.grp : undefined,
      permVersion: plane === 'studio' && typeof p.pv === 'number' && Number.isFinite(p.pv) ? p.pv : undefined,
    };
  } catch {
    return null;
  }
}

const optionalString = (v: unknown): boolean => v === undefined || typeof v === 'string';

/**
 * Light shape check on a presence entry from another replica: the fields
 * `visiblePresence` and the clients read must have the right types, so a
 * malformed peer cannot break filtering or a client. Not a full schema parse
 * (it runs for every entry of every snapshot).
 */
function isPresenceEntryShape(e: unknown): e is PresenceEntry {
  if (!e || typeof e !== 'object') return false;
  const p = e as Record<string, unknown>;
  if (typeof p.sessionId !== 'string' || typeof p.lastSeen !== 'string') return false;
  if (!optionalString(p.userId) || !optionalString(p.subjectId)) return false;
  if (!optionalString(p.collection) || !optionalString(p.itemId) || !optionalString(p.focus)) return false;
  if (p.lock !== undefined) {
    const lock = p.lock as { field?: unknown; since?: unknown } | null;
    if (!lock || typeof lock !== 'object' || typeof lock.field !== 'string' || typeof lock.since !== 'string') return false;
  }
  return true;
}

function send(ws: WebSocket, data: unknown): void {
  try {
    ws.send(JSON.stringify(data));
  } catch {
    /* already closed */
  }
}
