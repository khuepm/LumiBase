import { z } from 'zod';
import { AUTH_EVENT_COLLECTION_PREFIX } from '../platform/auth-hooks';
import { FORM_SUBMISSION_EVENT } from './forms';

/**
 * Change Feed Zod schemas + cursor codec
 * (spec: `.kiro/specs/cdc-extension-integration`).
 *
 * Cursor convention: the feed is ordered by the composite keyset
 * `(occurred_at, id)` — event PKs are nanoid (matching the audit-table
 * convention; no uuidv7 dependency), so the id alone carries no order.
 * A cursor is the opaque base64url token of `"<occurredAtMs>:<eventId>"`,
 * shared by the pull API (`meta.nextCursor`), ack, and replay so consumers
 * never construct or interpret the pair themselves.
 */

export const CDC_FEED_SCHEMA_VERSION = 1;

export const CdcOperationSchema = z.enum(['create', 'update', 'delete']);
/**
 * Resource kind an event describes. `item` is content-row changes (the v1
 * default); `collection`/`field` are schema changes; `setting` is site config.
 * `auth` is an auth event (`collection` = `auth:user.created`): delivered only
 * to a consumer whose collection filter names it. `form` is a public form
 * submission (`collection` = `form:<key>`), under the same rule.
 * The envelope `type` is `<plural>.<operation>` — see {@link cdcEventType}.
 */
export const CdcResourceSchema = z.enum(['item', 'collection', 'field', 'setting', 'auth', 'form']);
/** Resources a consumer receives only by naming their collection: they describe people, not content. */
export const CDC_NAMED_ONLY_RESOURCES = ['auth', 'form'] as const satisfies ReadonlyArray<z.infer<typeof CdcResourceSchema>>;
export const CdcActorTypeSchema = z.enum(['user', 'api_key', 'agent', 'system']);
export const CdcSourceSchema = z.enum(['api', 'agent', 'flow', 'system']);
export const CdcPayloadModeSchema = z.enum(['reference', 'snapshot']);
export const CdcSubscriptionKindSchema = z.enum(['pull', 'webhook', 'extension']);
export const CdcSubscriptionStatusSchema = z.enum(['active', 'paused', 'dead', 'stale']);

export interface CdcCursor {
  /** Epoch milliseconds of the event's `occurred_at` (keyset major key). */
  occurredAtMs: number;
  /** Event id (nanoid) — deterministic tie-breaker within the same ms. */
  eventId: string;
}

const CURSOR_SEPARATOR = ':';

/** base64url without padding — WebCrypto-era safe on Workers and Node. */
function toBase64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function fromBase64Url(input: string): string | null {
  try {
    const b64 = input.replace(/-/g, '+').replace(/_/g, '/');
    const binary = atob(b64);
    const bytes = Uint8Array.from(binary, (ch) => ch.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return null;
  }
}

export function encodeCdcCursor(cursor: CdcCursor): string {
  return toBase64Url(`${cursor.occurredAtMs}${CURSOR_SEPARATOR}${cursor.eventId}`);
}

const BASE64URL_TOKEN = /^[A-Za-z0-9_-]+$/;
const DECIMAL_MS = /^(0|[1-9][0-9]*)$/;

/**
 * Returns null on any malformed token — callers map that to 400.
 *
 * Only the exact token `encodeCdcCursor` would produce is accepted. `atob`
 * alone is too lenient: it takes the standard-base64 alphabet (`+`, `/`, `=`),
 * and `Number()` reads whitespace or `''` as `0`, so a token such as `Czo+`
 * (`"\v:>"`) decoded to `{ occurredAtMs: 0, eventId: '>' }` — a garbage cursor
 * silently read as "from the beginning". The final round-trip check keeps any
 * other non-canonical spelling out as well.
 */
export function decodeCdcCursor(token: string): CdcCursor | null {
  if (!BASE64URL_TOKEN.test(token)) return null;
  const raw = fromBase64Url(token);
  if (raw === null) return null;
  const sep = raw.indexOf(CURSOR_SEPARATOR);
  if (sep <= 0 || sep === raw.length - 1) return null;
  const msText = raw.slice(0, sep);
  if (!DECIMAL_MS.test(msText)) return null;
  const ms = Number(msText);
  const eventId = raw.slice(sep + 1);
  if (!Number.isSafeInteger(ms) || eventId.length === 0) return null;
  const cursor = { occurredAtMs: ms, eventId };
  return encodeCdcCursor(cursor) === token ? cursor : null;
}

export const CdcCursorTokenSchema = z
  .string()
  .min(1)
  .refine((token) => decodeCdcCursor(token) !== null, {
    message: 'Malformed cursor token',
  });

/**
 * Delivery envelope (design §4). `id` is the idempotency key; `cursor` is
 * this event's own keyset token so consumers can ack mid-batch. `data` is
 * present only in snapshot mode and is already masked.
 */
/** Maps a resource kind to the plural namespace used in the envelope `type`. */
export const CDC_RESOURCE_TYPE_PREFIX = {
  item: 'items',
  collection: 'collections',
  field: 'fields',
  setting: 'settings',
  auth: 'auth',
  form: 'form',
} as const satisfies Record<z.infer<typeof CdcResourceSchema>, string>;

/** Builds the envelope `type` string, e.g. `('collection','update') → 'collections.update'`. */
export function cdcEventType(
  resource: z.infer<typeof CdcResourceSchema>,
  operation: z.infer<typeof CdcOperationSchema>,
  collection?: string,
): string {
  // `auth:user.created` → `auth.user.created`: the event name says more than
  // the operation does.
  if (resource === 'auth' && collection?.startsWith(AUTH_EVENT_COLLECTION_PREFIX)) {
    return `auth.${collection.slice(AUTH_EVENT_COLLECTION_PREFIX.length)}`;
  }
  if (resource === 'form') return FORM_SUBMISSION_EVENT;
  return `${CDC_RESOURCE_TYPE_PREFIX[resource]}.${operation}`;
}

export const EventEnvelopeSchema = z.object({
  id: z.string().min(1),
  type: z.string().regex(/^((items|collections|fields|settings|auth)\.(create|update|delete)|auth\.(user|session|mfa)\.[a-z_]+|form\.submission\.created)$/),
  schemaVersion: z.number().int().min(1),
  siteId: z.string().min(1),
  collection: z.string().min(1),
  itemId: z.string().min(1),
  operation: CdcOperationSchema,
  occurredAt: z.string().datetime(),
  actor: z.object({
    type: CdcActorTypeSchema,
    id: z.string().min(1).optional(),
  }),
  source: CdcSourceSchema,
  changedFields: z.array(z.string()).optional(),
  data: z.record(z.string(), z.unknown()).optional(),
  cursor: CdcCursorTokenSchema,
});

export const CdcSubscriptionCreateSchema = z
  .object({
    name: z.string().min(1).max(128),
    kind: CdcSubscriptionKindSchema,
    collections: z.array(z.string().min(1)).default([]),
    operations: z.array(CdcOperationSchema).default([]),
    payload_mode: CdcPayloadModeSchema.default('reference'),
    webhook_id: z.string().min(1).optional(),
    extension_name: z.string().min(1).optional(),
  })
  .superRefine((sub, ctx) => {
    if (sub.kind === 'webhook' && !sub.webhook_id) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['webhook_id'],
        message: 'webhook_id is required for kind=webhook',
      });
    }
    if (sub.kind === 'extension' && !sub.extension_name) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['extension_name'],
        message: 'extension_name is required for kind=extension',
      });
    }
  });

/** kind is immutable after creation; status flips only between active/paused here. */
export const CdcSubscriptionPatchSchema = z.object({
  name: z.string().min(1).max(128).optional(),
  collections: z.array(z.string().min(1)).optional(),
  operations: z.array(CdcOperationSchema).optional(),
  payload_mode: CdcPayloadModeSchema.optional(),
  status: z.enum(['active', 'paused']).optional(),
});

export const CdcAckSchema = z.object({
  cursor: CdcCursorTokenSchema,
});

export const CdcReplaySchema = z
  .object({
    cursor: CdcCursorTokenSchema.optional(),
    occurred_after: z.string().datetime().optional(),
  })
  .refine((r) => (r.cursor !== undefined) !== (r.occurred_after !== undefined), {
    message: 'Provide exactly one of cursor or occurred_after',
  });

const csvToArray = (value: unknown) =>
  typeof value === 'string' && value.length > 0 ? value.split(',') : value;

export const CdcFeedQuerySchema = z.object({
  cursor: CdcCursorTokenSchema.optional(),
  collections: z.preprocess(csvToArray, z.array(z.string().min(1)).optional()),
  operations: z.preprocess(csvToArray, z.array(CdcOperationSchema).optional()),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  /**
   * Long-poll budget in seconds (0 = return immediately). When the first read
   * is empty, the server holds the request and re-reads until an event appears
   * or the budget elapses. Capped at 25s to stay under typical edge/gateway
   * request timeouts.
   */
  wait: z.coerce.number().int().min(0).max(25).default(0),
});

/**
 * `GET /api/v1/cdc/stream` (Server-Sent Events). Same keyset and filters as
 * the pull API; the stream is the pull API with the connection left open.
 */
export const CdcStreamQuerySchema = z.object({
  /** Resume after this event. The `Last-Event-ID` header takes precedence. */
  cursor: CdcCursorTokenSchema.optional(),
  /**
   * Where to start without a cursor: `earliest` replays the retained feed
   * first (the pull API's behaviour), `now` delivers only what happens next.
   */
  from: z.enum(['earliest', 'now']).default('earliest'),
  collections: z.preprocess(csvToArray, z.array(z.string().min(1)).optional()),
  operations: z.preprocess(csvToArray, z.array(CdcOperationSchema).optional()),
  /** `snapshot` carries the (masked) row in `data`; `reference` leaves it out. */
  payload: CdcPayloadModeSchema.default('snapshot'),
  /** Seconds between keep-alive comments while the feed is idle. */
  heartbeat: z.coerce.number().int().min(5).max(60).default(15),
});

/** Per-site settings under key `cdc_feed` (Req 1.5, 6.1). */
export const CdcFeedSettingsSchema = z.object({
  enabled: z.boolean().default(false),
  retentionDays: z.number().int().min(1).max(90).default(7),
});

export type CdcOperation = z.infer<typeof CdcOperationSchema>;
export type CdcResource = z.infer<typeof CdcResourceSchema>;
export type CdcActorType = z.infer<typeof CdcActorTypeSchema>;
export type CdcSource = z.infer<typeof CdcSourceSchema>;
export type CdcPayloadMode = z.infer<typeof CdcPayloadModeSchema>;
export type CdcSubscriptionKind = z.infer<typeof CdcSubscriptionKindSchema>;
export type CdcSubscriptionStatus = z.infer<typeof CdcSubscriptionStatusSchema>;
export type CdcEventEnvelope = z.infer<typeof EventEnvelopeSchema>;
export type CdcSubscriptionCreateInput = z.infer<typeof CdcSubscriptionCreateSchema>;
export type CdcSubscriptionPatchInput = z.infer<typeof CdcSubscriptionPatchSchema>;
export type CdcAckInput = z.infer<typeof CdcAckSchema>;
export type CdcReplayInput = z.infer<typeof CdcReplaySchema>;
export type CdcFeedQuery = z.infer<typeof CdcFeedQuerySchema>;
export type CdcStreamQuery = z.infer<typeof CdcStreamQuerySchema>;
export type CdcFeedSettings = z.infer<typeof CdcFeedSettingsSchema>;
