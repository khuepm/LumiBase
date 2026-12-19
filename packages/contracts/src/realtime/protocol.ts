/**
 * Realtime protocol — shared contract between the realtime hub (SiteRoom DO on
 * Cloudflare, in-process hub on Docker) and every client (Studio, SDK, FE apps).
 *
 * Two planes share the same wire protocol but are strictly isolated at fan-out:
 *   - `studio`  — admin users (rows in the `users` table). Subscribe by collection.
 *   - `public`  — end-user / audience (app-owned table, keyed by e.g. citizenID,
 *                 mapped to a `subjectId`). Addressed by subject or channel.
 *
 * Backward compatibility: the `studio` messages (`subscribe`/`unsubscribe`/
 * `presence`/`pong`) match the original `lumibase-sync-v1` protocol byte-for-byte,
 * so existing Studio clients keep working. Audience messages (`join`/`leave`) and
 * the `plane` field on `welcome` are additive.
 */

import { z } from 'zod';
import { conditionRuleSchema } from '../schemas/insights';

export const PROTOCOL = 'lumibase-sync-v1';

/** Realtime plane — see module docs. */
export const planeSchema = z.enum(['studio', 'public']);
export type Plane = z.infer<typeof planeSchema>;

/** Item mutation action. */
export const realtimeActionSchema = z.enum(['create', 'update', 'delete']);
export type RealtimeAction = z.infer<typeof realtimeActionSchema>;

// ─── Client → Server ────────────────────────────────────────────────────────

/** A field name (or dotted path) as presence carries it (#685). */
export const presenceFieldSchema = z
  .string()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9_.-]+$/);

/** A co-edited document id (`formatCoEditDocKey`, #854) as the wire carries it. */
export const coEditDocIdSchema = z.string().min(9).max(700);

/**
 * Largest awareness frame (base64 `y-protocols/awareness` update), #854. One
 * entry with a name, colour and cursor is a few hundred bytes; the relay also
 * caps the decoded state (`COEDIT_LIMITS.maxAwarenessStateBytes`).
 */
export const COEDIT_AWARENESS_MAX_CHARS = 4096;

/** Largest `meta` a presence message may carry, serialized (#685). */
export const PRESENCE_META_MAX_BYTES = 2048;

export const clientMessageSchema = z.discriminatedUnion('type', [
  // studio plane. `filter` is an optional Directus-style condition rule
  // evaluated server-side per subscription. Studio collection broadcasts are
  // signal-only (no row data on the wire), so the rule is evaluated over the
  // event ENVELOPE only: `collection` / `action` / `itemId`.
  z.object({
    type: z.literal('subscribe'),
    collection: z.string().min(1),
    filter: conditionRuleSchema.optional(),
  }),
  z.object({ type: z.literal('unsubscribe'), collection: z.string().min(1) }),
  z.object({
    type: z.literal('presence'),
    collection: z.string().optional(),
    itemId: z.string().optional(),
    meta: z.record(z.string(), z.unknown()).optional(),
    /**
     * Field the user has focused in the item editor (#685); `null` on blur.
     * Only meaningful with `itemId`.
     */
    focus: presenceFieldSchema.nullable().optional(),
    /**
     * Field the user is editing and soft-locks (#685); `null` releases it.
     * The server stamps when the lock was taken, so a later claim on the same
     * field (a takeover) wins.
     */
    lock: presenceFieldSchema.nullable().optional(),
  }),
  // audience plane (new)
  z.object({ type: z.literal('join'), channel: z.string().min(1) }),
  z.object({ type: z.literal('leave'), channel: z.string().min(1) }),
  // studio plane — field co-editing (#854). `grant` is the short-lived
  // signed doc grant from `GET /api/v1/coedit/state`; sending `doc.join`
  // again with a fresh grant renews membership. Document updates themselves
  // go over HTTP (stored before they are acknowledged); only awareness
  // (cursors, selections) travels over the socket.
  z.object({ type: z.literal('doc.join'), doc: coEditDocIdSchema, grant: z.string().min(1).max(4096) }),
  z.object({ type: z.literal('doc.leave'), doc: coEditDocIdSchema }),
  z.object({
    type: z.literal('doc.awareness'),
    doc: coEditDocIdSchema,
    update: z.string().min(1).max(COEDIT_AWARENESS_MAX_CHARS),
  }),
  // shared
  z.object({ type: z.literal('pong') }),
]);
export type ClientMessage = z.infer<typeof clientMessageSchema>;

// ─── Server → Client ──────────────────────────────────────────────────────────

export const presenceEntrySchema = z.object({
  sessionId: z.string(),
  userId: z.string().optional(),
  subjectId: z.string().optional(),
  collection: z.string().optional(),
  itemId: z.string().optional(),
  meta: z.record(z.string(), z.unknown()).optional(),
  /** Focused field in the item editor (#685). */
  focus: z.string().optional(),
  /** Soft-locked field and when (server time) the lock was taken (#685). */
  lock: z.object({ field: z.string(), since: z.string() }).optional(),
  lastSeen: z.string(),
});
export type PresenceEntry = z.infer<typeof presenceEntrySchema>;

export const serverMessageSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('welcome'), sessionId: z.string(), plane: planeSchema }),
  z.object({ type: z.literal('joined'), channel: z.string() }),
  z.object({ type: z.literal('left'), channel: z.string() }),
  z.object({
    type: z.literal('event'),
    collection: z.string().optional(),
    action: realtimeActionSchema.optional(),
    itemId: z.string().optional(),
    channel: z.string().optional(),
    payload: z.unknown(),
  }),
  z.object({ type: z.literal('notification'), payload: z.record(z.string(), z.unknown()) }),
  z.object({ type: z.literal('presence'), users: z.array(presenceEntrySchema) }),
  z.object({ type: z.literal('error'), code: z.string(), message: z.string() }),
  // Field co-editing (#854).
  z.object({ type: z.literal('doc.joined'), doc: z.string(), expiresAt: z.string() }),
  z.object({ type: z.literal('doc.left'), doc: z.string() }),
  /** A stored update from another collaborator (base64 Yjs update). */
  z.object({ type: z.literal('doc.update'), doc: z.string(), generation: z.number().int(), update: z.string() }),
  /** The field was replaced outside the session: reload at `generation`. */
  z.object({ type: z.literal('doc.reset'), doc: z.string(), generation: z.number().int() }),
  z.object({ type: z.literal('doc.awareness'), doc: z.string(), update: z.string() }),
  z.object({ type: z.literal('doc.error'), doc: z.string(), code: z.string(), message: z.string() }),
  /**
   * Gap hint (#354, Docker multi-replica): the server's cross-replica link was
   * down, so events published elsewhere in the meantime were not delivered.
   * Clients should refetch what they display (and re-request presence).
   */
  z.object({ type: z.literal('resync'), reason: z.literal('transport-reconnected') }),
  z.object({ type: z.literal('ping') }),
  z.object({ type: z.literal('pong') }),
]);
export type ServerMessage = z.infer<typeof serverMessageSchema>;

// ─── Publish envelope (server-internal: worker/service → hub) ───────────────────

/**
 * Recipient selector for a published event.
 *
 * - `userId`    — a specific admin (studio plane).
 * - `subjectId` — a specific end-user (public plane); app maps citizenID→subjectId.
 * - `channel`   — every session in the plane that has joined this channel.
 *
 * An empty target means "broadcast by collection subscription" (legacy studio
 * behaviour). Fields are OR-combined: a session matches if ANY set field matches.
 */
export const realtimeTargetSchema = z.object({
  userId: z.string().optional(),
  subjectId: z.string().optional(),
  channel: z.string().optional(),
});
export type RealtimeTarget = z.infer<typeof realtimeTargetSchema>;

export const realtimeEventSchema = z.object({
  type: z.enum(['event', 'notification']),
  /** Plane isolation — an event is only ever delivered to sessions on this plane. */
  plane: planeSchema.default('studio'),
  /** Recipient selector. Omit for a collection broadcast (studio). */
  target: realtimeTargetSchema.optional(),
  collection: z.string().optional(),
  action: realtimeActionSchema.optional(),
  itemId: z.string().optional(),
  payload: z.unknown(),
  /**
   * Field-level allowlist (Req 3.5). When set and the payload is an object, the
   * hub delivers ONLY these top-level keys — used to strip non-public fields
   * from audience-plane events. Absent → the full payload is delivered.
   */
  fields: z.array(z.string()).optional(),
  /** Actor that triggered the mutation. Skip-echo applies to studio only. */
  actorUserId: z.string().optional(),
  /**
   * Per-permission-group variants of a studio collection event (#353). When
   * set, the hub ignores `action`/`payload` above and delivers to a session
   * only the variant its ticket's permission group maps to — a group that is
   * absent from `groups` receives nothing. `pv` is the permission version the
   * variants were computed under; a session holding an older one is dropped so
   * it reconnects with a fresh ticket.
   */
  masked: z
    .object({
      pv: z.number().int(),
      variants: z.array(z.object({ action: realtimeActionSchema, payload: z.unknown() })),
      groups: z.record(z.string(), z.number().int().nonnegative()),
    })
    .optional(),
  /**
   * A co-editing frame (#854): delivered only to sessions that joined `doc`
   * with a valid grant, never through collection subscriptions. `update` is
   * set for a stored update, `reset` for a new generation.
   */
  doc: z
    .object({
      /** The document. Absent only with `regrant` (every document of the site). */
      id: coEditDocIdSchema.optional(),
      generation: z.number().int(),
      update: z.string().optional(),
      reset: z.boolean().optional(),
      /**
       * Permissions of the site changed (#916): every doc grant issued before
       * now may be stale. The room asks each member to renew at once and stops
       * relaying to those who do not come back with a newer grant.
       */
      regrant: z.boolean().optional(),
      /** Realtime session that sent the update over HTTP (skip echo). */
      originSessionId: z.string().optional(),
    })
    .optional(),
});
export type RealtimeEvent = z.infer<typeof realtimeEventSchema>;

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Parse an inbound client frame; returns null on malformed/unknown shape. */
export function parseClientMessage(raw: unknown): ClientMessage | null {
  const result = clientMessageSchema.safeParse(raw);
  return result.success ? result.data : null;
}
