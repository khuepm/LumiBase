/**
 * `settings.*` Change Feed events (#355).
 *
 * One envelope per committed write of a site setting:
 * `settings.create` / `settings.update` / `settings.delete`, with
 * `collection` = {@link SETTINGS_EVENT_COLLECTION} and `itemId` = the setting
 * key. Same outbox, same enabled flag, same delivery paths as item events.
 *
 * **No secret ever reaches the outbox.** A settings value can hold
 * credentials (`media.signedTransform.secret`, provider tokens, wrapped
 * keys), and an outbox row is stored for the retention window and sent to
 * webhooks and extensions. The stored payload is therefore built by
 * {@link settingEventPayload}, which is stricter than the read API's
 * redaction: it redacts by field name (the read API's list plus key material,
 * hashes, salts, signatures, certificates, connection strings) and by value
 * shape (PEM blocks, URLs with embedded credentials), and it drops the value
 * altogether for platform-owned keys. A consumer that needs the current value
 * reads `GET /api/v1/settings/:key`, where the caller's own access applies.
 *
 * Like every outbox write, this never throws and never fails the settings
 * write it follows.
 */

import type { Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { settings, type Database } from '@lumibase/database';
import type { CdcOperation, CdcSource } from '@lumibase/contracts/schemas';
import type { CacheProvider, QueueProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../../env';
import { runDetached } from '../../../lib/detached';
import {
  isSecretSettingField,
  REDACTED,
} from '../../../services/settings-redaction';
import { isReservedSettingKey } from '../../../services/settings-write-guard';
import { AuditLogger } from '../../audit/logger';
import { CDC_DISPATCH_QUEUE } from './dispatcher';
import { OutboxWriter, type OutboxActor } from './outbox-writer';

/**
 * `collection` of every settings event. The colon keeps it apart from content
 * collections (whose names cannot contain one), so a subscription can name it
 * in its collection filter without ever matching a collection called
 * `settings`.
 */
export const SETTINGS_EVENT_COLLECTION = 'settings:site';

/** Field-name fragments redacted in events on top of the read API's list. */
const EVENT_SECRET_FRAGMENTS = [
  'dek',
  'kek',
  'salt',
  'hash',
  'signature',
  'certificate',
  'cert',
  'dsn',
  'connectionstring',
  'cookie',
  'authorization',
  'bearer',
  'pem',
  'jwk',
  'seed',
  'pin',
];

function isEventSecretField(name: string): boolean {
  if (isSecretSettingField(name)) return true;
  const norm = name.toLowerCase().replace(/[^a-z]/g, '');
  // Any field with `key` in its name: signing keys, wrapped keys, key lists,
  // key objects. A public key or a site key is redacted too (and so is a
  // `hotkeys` map); a missing harmless value costs a consumer one read, a
  // leaked private one cannot be taken back.
  if (norm.includes('key')) return true;
  return EVENT_SECRET_FRAGMENTS.some((fragment) => norm.includes(fragment));
}

const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----/;
/** `scheme://user:password@host` — a connection string or a webhook URL with credentials. */
const URL_WITH_CREDENTIALS = /^[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@/i;

function isSecretLookingString(value: string): boolean {
  return PEM_BLOCK.test(value) || URL_WITH_CREDENTIALS.test(value);
}

/** Deep copy of `value` with every secret-bearing field and secret-shaped string redacted. */
export function redactSettingValueForEvent(value: unknown): unknown {
  if (typeof value === 'string') return isSecretLookingString(value) ? REDACTED : value;
  if (Array.isArray(value)) return value.map(redactSettingValueForEvent);
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [name, inner] of Object.entries(value as Record<string, unknown>)) {
      out[name] = isEventSecretField(name) ? REDACTED : redactSettingValueForEvent(inner);
    }
    return out;
  }
  return value;
}

export interface SettingChange {
  key: string;
  operation: CdcOperation;
  /** Value after the write; ignored on delete. */
  value?: unknown;
  scope?: string | null;
}

/**
 * Outbox payload of a settings event: `{ key, scope, value }` with the value
 * redacted, or `{ key, scope }` alone for a platform-owned key. Pure.
 */
export function settingEventPayload(change: SettingChange): Record<string, unknown> {
  const payload: Record<string, unknown> = { key: change.key, scope: change.scope ?? 'site' };
  if (change.operation === 'delete' || isReservedSettingKey(change.key)) return payload;
  payload['value'] = redactSettingValueForEvent(change.value ?? {});
  return payload;
}

export interface SettingEventDeps {
  db: Database;
  siteId: string;
  cache?: CacheProvider;
  queue?: QueueProvider;
  actor?: OutboxActor;
  source?: CdcSource;
}

/** Append one settings event. Never throws. */
export function publishSettingEvent(deps: SettingEventDeps, change: SettingChange): Promise<void> {
  return publishSettingEvents(deps, [change]);
}

/** Append one settings event per change, in order. Never throws. */
export async function publishSettingEvents(deps: SettingEventDeps, changes: readonly SettingChange[]): Promise<void> {
  if (changes.length === 0) return;
  try {
    const { db, siteId } = deps;
    const actor: OutboxActor = deps.actor ?? { type: 'system' };
    const changedFieldsOf = ({ operation, value }: SettingChange) =>
      operation !== 'delete' && value !== null && typeof value === 'object' && !Array.isArray(value)
        ? Object.keys(value as Record<string, unknown>)
        : null;
    const written = await new OutboxWriter({
      db,
      siteId,
      cache: deps.cache,
      getSensitiveFields: async () => new Set<string>(),
      auditWarn: async (warning) => {
        await new AuditLogger({ db, siteId }).write({
          event: warning.event,
          requestId: null,
          metadata: { ...warning },
        });
      },
    }).writeMany(
      changes.map((change) => ({
        resource: 'setting' as const,
        collection: SETTINGS_EVENT_COLLECTION,
        itemId: change.key,
        operation: change.operation,
        // The writer drops the payload of a delete; the key is the item id.
        payload: settingEventPayload(change),
        changedFields: changedFieldsOf(change),
      })),
      actor,
      deps.source ?? (actor.type === 'system' ? 'system' : actor.type === 'agent' ? 'agent' : 'api'),
    );
    if (written.written && deps.queue) {
      // The periodic sweep delivers it anyway; this only shortens the wait.
      await deps.queue.enqueue(CDC_DISPATCH_QUEUE, 'dispatch', { siteId }).catch(() => undefined);
    }
  } catch {
    // feed capture must never take a settings write down
  }
}

/** Who the Change Feed names for a write this request makes. */
export function feedActorOf(c: Context<AppEnv>): OutboxActor {
  const auth = c.get('auth');
  if (auth?.apiKeyId) return { type: 'api_key', id: auth.apiKeyId };
  if (auth?.userId) return { type: 'user', id: auth.userId };
  return { type: 'system' };
}

function depsOf(c: Context<AppEnv>, siteId: string): SettingEventDeps | null {
  const db = c.get('db');
  if (!db || !siteId) return null;
  const runtime = c.get('runtime');
  return { db, siteId, cache: runtime?.cache, queue: runtime?.queue, actor: feedActorOf(c) };
}

/**
 * Publish a settings event for the current request. `change.value` is what was
 * written.
 *
 * The publish is kept alive past the response, and also returned: a settings
 * write awaits it before answering, so two writes one caller makes in a row
 * reach the feed in that order (#1317). It never rejects.
 */
export function emitSettingEvent(
  c: Context<AppEnv>,
  change: SettingChange,
  siteId = c.get('siteId'),
  source?: CdcSource,
): Promise<void> {
  const deps = depsOf(c, siteId);
  if (!deps) return Promise.resolve();
  const published = publishSettingEvent(source ? { ...deps, source } : deps, change);
  runDetached(c, published);
  return published;
}

/**
 * For the dedicated config endpoints (upload policy, DAM, OpenAPI, …) that
 * upsert one known key: publishes `settings.update` with the row as stored.
 * These keys always read as a default before their first write, so the first
 * write is an update from a consumer's point of view.
 *
 * Await it before answering, like {@link emitSettingEvent}: the row is read
 * again here, so a caller that has its answer and saves once more would
 * otherwise have the first event carry the second value (#1317).
 */
export function emitSettingSaved(c: Context<AppEnv>, key: string, siteId = c.get('siteId')): Promise<void> {
  const deps = depsOf(c, siteId);
  if (!deps) return Promise.resolve();
  const published = (async () => {
    try {
      const [row] = await deps.db
        .select({ value: settings.value, scope: settings.scope })
        .from(settings)
        .where(and(eq(settings.siteId, siteId), eq(settings.key, key)))
        .limit(1);
      if (!row) return;
      await publishSettingEvent(deps, { key, operation: 'update', value: row.value, scope: row.scope });
    } catch {
      // never surfaces
    }
  })();
  runDetached(c, published);
  return published;
}
