import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import type {
  RealtimeEventLike,
  RealtimeProvider,
  RealtimeTransportStatus,
} from '../../interfaces/realtime';

/**
 * Envelope a hub hands to its cross-node transport, and receives back from it.
 *
 * - `event` carries a `RealtimeEventLike` for the WS sessions of a site.
 * - `peer` carries an opaque hub-to-hub message (presence snapshots, #354);
 *   it is never delivered to the publishing node.
 */
export type RealtimeEnvelopeKind = 'event' | 'peer';

export interface RealtimeEnvelope {
  kind: RealtimeEnvelopeKind;
  data: unknown;
}

/** What a transport calls when a message from another node arrives. */
export interface RealtimeTransportSink {
  /**
   * Deliver a remote envelope. `siteId` is the site of the CHANNEL the message
   * arrived on (never a value read from the message body), `origin` the node id
   * of the publishing hub.
   */
  receive(siteId: string, origin: string, envelope: RealtimeEnvelope): void;
  /**
   * The site's channel is subscribed and the transport can publish — after
   * the first subscribe and again after every reconnect. Messages sent before
   * this point (e.g. a presence sync request) may have been lost.
   *
   * `info.resumed` is `true` when the site's subscription was lost and is now
   * back (the subscriber connection dropped and reconnected): remote events
   * published in between were dropped, so local sessions have a gap.
   */
  siteReady?(siteId: string, info?: SiteReadyInfo): void;
}

/** Detail passed with a site-ready notification. */
export interface SiteReadyInfo {
  /**
   * `true` after a reconnect that lost the site's subscription (a gap in
   * remote events is possible); `false` on the first subscribe.
   */
  resumed: boolean;
}

/**
 * Cross-node fan-out for the in-process hub (#354). A transport moves envelopes
 * between hubs on different processes; the hub keeps doing local delivery
 * itself, so a transport never sees — and never needs to echo back — what a hub
 * delivers to its own sessions.
 *
 * Contract:
 * - `publish` is fire-and-forget and MUST NOT buffer while the backend is
 *   unreachable: a cross-node message that cannot be sent now is dropped and
 *   counted, never queued.
 * - `subscribeSite` / `unsubscribeSite` are called once per transition (the hub
 *   ref-counts), so one site is subscribed at most once per node.
 */
export interface RealtimeTransport {
  start(nodeId: string, sink: RealtimeTransportSink): void;
  publish(siteId: string, envelope: RealtimeEnvelope): void;
  subscribeSite(siteId: string): void;
  unsubscribeSite(siteId: string): void;
  status(): Omit<RealtimeTransportStatus, 'nodeId'>;
  close(): Promise<void>;
}

export type PeerMessageHandler = (message: unknown, origin: string) => void;

/**
 * In-process realtime hub for the Docker/Node runtime.
 *
 * `publish()` emits into a per-site EventEmitter that the Node WebSocket server
 * (see `apps/cms/src/realtime/node-hub.ts`) subscribes to. With a
 * {@link RealtimeTransport} attached (Redis pub/sub, #354) the same event is
 * also sent to every other replica, which emits it into ITS emitter; the
 * publishing node drops its own message when it comes back (node-id skip-echo),
 * so each local subscriber sees an event exactly once.
 *
 * Without a transport the hub is exactly the single-node hub it always was.
 */
export class InProcessRealtimeHub {
  private readonly emitter = new EventEmitter();
  /** Live subscriptions per site (events + peer handlers), for the transport. */
  private readonly siteRefs = new Map<string, number>();
  private transport: RealtimeTransport | undefined;
  /** Identity of this hub on the transport. Unique per process start. */
  readonly nodeId: string;

  constructor(options: { nodeId?: string } = {}) {
    // A busy site can have many WS sessions; lift the default 10-listener cap.
    this.emitter.setMaxListeners(0);
    this.nodeId = options.nodeId ?? `${process.env.HOSTNAME || 'node'}:${randomUUID()}`;
  }

  private channel(siteId: string): string {
    return `site:${siteId}`;
  }

  private peerChannel(siteId: string): string {
    return `peer:${siteId}`;
  }

  private readyChannel(siteId: string): string {
    return `ready:${siteId}`;
  }

  /**
   * Called each time the transport becomes able to exchange messages for a
   * site (first subscribe, every reconnect). `info.resumed` tells a reconnect
   * after a lost subscription — events from other nodes may have been missed —
   * from the first subscribe. Does not hold a subscription on its own. Returns
   * an unsubscribe fn.
   */
  onSiteReady(siteId: string, handler: (info: SiteReadyInfo) => void): () => void {
    const ch = this.readyChannel(siteId);
    this.emitter.on(ch, handler);
    return () => this.emitter.off(ch, handler);
  }

  /**
   * Attach a cross-node transport. Sites that already have subscribers are
   * subscribed on it at once. At most one transport per hub.
   */
  attachTransport(transport: RealtimeTransport): void {
    if (this.transport) throw new Error('realtime hub already has a transport');
    this.transport = transport;
    transport.start(this.nodeId, {
      receive: (siteId, origin, envelope) => this.receiveRemote(siteId, origin, envelope),
      siteReady: (siteId, info) =>
        this.emitter.emit(this.readyChannel(siteId), { resumed: info?.resumed ?? false } satisfies SiteReadyInfo),
    });
    for (const siteId of this.siteRefs.keys()) transport.subscribeSite(siteId);
  }

  /** Detach and close the transport; the hub falls back to in-process only. */
  async detachTransport(): Promise<void> {
    const transport = this.transport;
    this.transport = undefined;
    if (transport) await transport.close();
  }

  /** Transport state for health checks and logs. */
  transportStatus(): RealtimeTransportStatus {
    if (!this.transport) {
      return {
        transport: 'in-process',
        state: 'local',
        nodeId: this.nodeId,
        publishedRemote: 0,
        receivedRemote: 0,
        droppedPublishes: 0,
        rejectedMessages: 0,
      };
    }
    return { ...this.transport.status(), nodeId: this.nodeId };
  }

  /** Emit an event to every subscriber of a site, on this node and others. */
  publish(siteId: string, event: RealtimeEventLike): void {
    this.emitter.emit(this.channel(siteId), event);
    this.transport?.publish(siteId, { kind: 'event', data: event });
  }

  /** Subscribe a WS session to a site's events. Returns an unsubscribe fn. */
  subscribe(siteId: string, handler: (event: RealtimeEventLike) => void): () => void {
    return this.listen(this.channel(siteId), siteId, handler as (...args: unknown[]) => void);
  }

  /**
   * Send a hub-to-hub message to the OTHER nodes holding sessions for a site.
   * Never delivered locally; a no-op without a transport.
   */
  publishPeer(siteId: string, message: unknown): void {
    this.transport?.publish(siteId, { kind: 'peer', data: message });
  }

  /** Receive hub-to-hub messages for a site from other nodes. */
  subscribePeer(siteId: string, handler: PeerMessageHandler): () => void {
    return this.listen(this.peerChannel(siteId), siteId, handler as (...args: unknown[]) => void);
  }

  private listen(channel: string, siteId: string, handler: (...args: unknown[]) => void): () => void {
    this.emitter.on(channel, handler);
    this.retain(siteId);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      this.emitter.off(channel, handler);
      this.release(siteId);
    };
  }

  private retain(siteId: string): void {
    const n = this.siteRefs.get(siteId) ?? 0;
    this.siteRefs.set(siteId, n + 1);
    if (n === 0) this.transport?.subscribeSite(siteId);
  }

  private release(siteId: string): void {
    const n = (this.siteRefs.get(siteId) ?? 0) - 1;
    if (n > 0) {
      this.siteRefs.set(siteId, n);
      return;
    }
    this.siteRefs.delete(siteId);
    this.transport?.unsubscribeSite(siteId);
  }

  private receiveRemote(siteId: string, origin: string, envelope: RealtimeEnvelope): void {
    // Skip-echo: our own publish was already delivered locally.
    if (origin === this.nodeId) return;
    if (envelope.kind === 'event') {
      this.emitter.emit(this.channel(siteId), envelope.data as RealtimeEventLike);
    } else {
      this.emitter.emit(this.peerChannel(siteId), envelope.data, origin);
    }
  }
}

/**
 * Docker realtime provider — publishes into a shared in-process hub. The hub
 * instance is shared with the Node WebSocket server so events reach live
 * sessions on the same process (and, with a transport, on other replicas).
 */
export class DockerRealtimeProvider implements RealtimeProvider {
  constructor(private readonly hub: InProcessRealtimeHub) {}

  isAvailable(): boolean {
    return true;
  }

  async publish(siteId: string, event: RealtimeEventLike): Promise<void> {
    try {
      this.hub.publish(siteId, event);
    } catch (err) {
      console.error('[realtime/docker] publish failed', err);
    }
  }

  transportStatus(): RealtimeTransportStatus {
    return this.hub.transportStatus();
  }
}

/**
 * Process-wide singleton hub. The WS server and the runtime provider must share
 * one instance for in-process delivery to work.
 */
let sharedHub: InProcessRealtimeHub | undefined;
export function getSharedRealtimeHub(): InProcessRealtimeHub {
  if (!sharedHub) sharedHub = new InProcessRealtimeHub();
  return sharedHub;
}
