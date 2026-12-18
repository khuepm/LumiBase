/**
 * Pure fan-out matching for the realtime hub.
 *
 * Extracted from `site-room.ts` so it can be unit-tested without importing
 * `cloudflare:workers` (which is unavailable under Node/vitest). `SiteRoom`
 * delegates its delivery decision to `shouldDeliver` and its wire framing to
 * `toWireMessage`.
 */

import type { RealtimeEvent } from '@lumibase/contracts';
import { evaluateRule, type ConditionRule } from '../services/conditions';

export interface FanoutSession {
  plane: 'studio' | 'public';
  userId?: string;
  subjectId?: string;
  /** Collections this session subscribed to (studio). */
  subscriptions: ReadonlySet<string>;
  /** Channels this session has joined (audience). */
  channels: ReadonlySet<string>;
  /**
   * Per-collection subscribe filters (optional). Studio collection broadcasts
   * are signal-only, so a filter is evaluated over the event ENVELOPE
   * (`collection` / `action` / `itemId`) — never row data.
   */
  filters?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * Permission group from the signed ticket (#353): `*` for an admin-bypass
   * principal, else the fingerprint of the principal's read permissions.
   * Absent (a ticket issued without one) = no masked event is ever delivered.
   */
  group?: string;
  /** Permission version the ticket's group was compiled under. */
  permVersion?: number;
}

/**
 * Read-gate for `subscribe`: the allowlist comes from the SIGNED ticket
 * (computed at issuance via PermissionService — the route has DB context, the
 * hub does not). `*` marks an admin-bypass principal. Fail-closed: an empty
 * allowlist (missing claim, public-plane session) denies every subscribe.
 */
export function canSubscribe(allowedCollections: ReadonlySet<string>, collection: string): boolean {
  return allowedCollections.has('*') || allowedCollections.has(collection);
}

/**
 * Decide whether an event should be delivered to a session. Matching order:
 *   1. plane must match (strict isolation between studio and public);
 *   2. targeted events match userId OR subjectId OR a joined channel;
 *   3. untargeted events match a collection subscription (legacy studio);
 *   4. studio skip-echo — an actor never receives its own mutation back.
 */
export function shouldDeliver(event: RealtimeEvent, session: FanoutSession): boolean {
  const plane = event.plane ?? 'studio';
  if (session.plane !== plane) return false;

  const target = event.target;
  if (target && (target.userId || target.subjectId || target.channel)) {
    const matchUser = !!target.userId && target.userId === session.userId;
    const matchSubject = !!target.subjectId && target.subjectId === session.subjectId;
    const matchChannel = !!target.channel && session.channels.has(target.channel);
    if (!matchUser && !matchSubject && !matchChannel) return false;
  } else if (event.collection) {
    if (!session.subscriptions.has(event.collection)) return false;
    const filter = session.filters?.get(event.collection);
    if (filter && !evaluateRule(filter as ConditionRule, envelopeOf(event))) return false;
  } else {
    return false; // no target and no collection → nobody to deliver to
  }

  if (plane === 'studio' && event.actorUserId && session.userId === event.actorUserId) {
    return false;
  }

  return true;
}

/** WS close code for a session whose permission group is out of date (#353). */
export const CLOSE_PERMISSIONS_CHANGED = 4403;

/** The frame sent just before a session is closed for stale permissions. */
export const PERMISSIONS_CHANGED_MESSAGE = {
  type: 'error',
  code: 'PERMISSIONS_CHANGED',
  message: 'Permissions changed; reconnect with a new ticket.',
} as const;

export type Delivery =
  /** Not for this session. */
  | { kind: 'skip' }
  /** Send `message`. */
  | { kind: 'send'; message: Record<string, unknown> }
  /**
   * The session's permission group predates the event's permission version.
   * Nothing may be delivered under the old group: the hub tells the client and
   * closes the socket, and the client reconnects with a fresh ticket.
   */
  | { kind: 'stale' };

/**
 * Full delivery decision for one session: {@link shouldDeliver}, then — for an
 * event that carries per-group variants (#353) — the variant of the session's
 * permission group. Fail-closed: no group on the session, a group the
 * publisher did not list, or an index out of range all mean `skip`.
 *
 * Subscribe filters see the action the session would actually receive (a
 * virtual `delete`/`create`), not the action of the underlying write.
 */
export function resolveDelivery(event: RealtimeEvent, session: FanoutSession): Delivery {
  const masked = event.masked;
  if (!masked) {
    return shouldDeliver(event, session) ? { kind: 'send', message: toWireMessage(event) } : { kind: 'skip' };
  }
  // Masked variants exist only for studio collection broadcasts.
  if ((event.plane ?? 'studio') !== 'studio' || !event.collection || event.target) return { kind: 'skip' };
  if (session.plane !== 'studio' || !session.subscriptions.has(event.collection)) return { kind: 'skip' };
  if ((session.permVersion ?? 0) < masked.pv) return { kind: 'stale' };
  if (!session.group || !Object.prototype.hasOwnProperty.call(masked.groups, session.group)) return { kind: 'skip' };
  const variant = masked.variants[masked.groups[session.group]!];
  if (!variant) return { kind: 'skip' };
  const own: RealtimeEvent = { ...event, masked: undefined, action: variant.action, payload: variant.payload };
  return shouldDeliver(own, session) ? { kind: 'send', message: toWireMessage(own) } : { kind: 'skip' };
}

/** The filterable view of an event — envelope fields only (signal-only wire). */
function envelopeOf(event: RealtimeEvent): Record<string, unknown> {
  return { collection: event.collection, action: event.action, itemId: event.itemId };
}

/**
 * Project an event's payload down to its `fields` allowlist (Req 3.5). Only
 * applies when `fields` is set and the payload is a plain object; otherwise the
 * payload passes through unchanged. Keeps non-public fields off the wire.
 */
export function projectPayload(event: RealtimeEvent): unknown {
  const fields = event.fields;
  const payload = event.payload;
  if (!fields || fields.length === 0) return payload;
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return payload;
  const src = payload as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of fields) {
    if (Object.prototype.hasOwnProperty.call(src, key)) out[key] = src[key];
  }
  return out;
}

/** Map an internal publish envelope to the client-facing wire message. */
export function toWireMessage(event: RealtimeEvent): Record<string, unknown> {
  if (event.type === 'notification') {
    return { type: 'notification', payload: event.payload };
  }
  return {
    type: 'event',
    collection: event.collection,
    action: event.action,
    itemId: event.itemId,
    channel: event.target?.channel,
    payload: projectPayload(event),
  };
}
