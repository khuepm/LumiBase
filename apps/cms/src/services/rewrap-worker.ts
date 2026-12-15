import { and, asc, eq, gt, isNull, type SQL } from 'drizzle-orm';
import { collections, items, scopeSite, type Database } from '@lumibase/database';
import type { KeyProvider } from '@lumibase/runtime';
import { CryptoService, type CryptoContext } from './crypto-service';
import { parseEnvelope } from './crypto/envelope-codec';
import { unwrapDek, wrapDek } from './crypto/envelope-encryption';
import { SchemaService } from './schema-service';
import { rewrapSubmissions } from '../modules/forms/privacy';
import {
  rewriteRowColumns,
  rewriteWithRetry,
  writeIfUnchanged,
  type RewriteOutcome,
  type RewriteRow,
} from './crypto/item-rewrite';

/**
 * Key-rotation rewrap worker (regulated-content-readiness task 3.5; Req 3.6).
 *
 * Walks encrypted fields and upgrades any ciphertext still tagged with a
 * non-active key version to the current active key (decrypt with the old key,
 * re-encrypt with the active key under the same AAD context). Idempotent and
 * resumable via an item-id cursor: a field already on the active version is
 * skipped, so a re-run over the same range is a no-op.
 *
 * Writes are version-checked (`AND version = <read>`, see
 * `crypto/item-rewrite.ts`) so a concurrent `PATCH` is never overwritten; a
 * row that keeps losing the race ends the batch before it (`conflicts: 1`)
 * and is retried on the next run.
 */

export const REWRAP_QUEUE = 'encryption-rewrap';

export interface RewrapDeps {
  db: Database;
  siteId: string;
  keyProvider: KeyProvider;
}

export interface RewrapBatchResult {
  scanned: number;
  rewrapped: number;
  /**
   * Rows left unprocessed because concurrent writes kept winning (0 or 1: the
   * batch stops at such a row and `nextCursor` points just before it).
   */
  conflicts: number;
  /** Pass back as `cursor` to resume; null when the scan is complete. */
  nextCursor: string | null;
}

/**
 * Rewrap one batch of items after the cursor. Returns the next cursor (the last
 * item id processed) or null when no more items remain.
 */
export async function rewrapBatch(
  deps: RewrapDeps,
  opts: { cursor?: string | null; batchSize?: number } = {},
): Promise<RewrapBatchResult> {
  const batchSize = Math.min(opts.batchSize ?? 100, 500);
  const crypto = new CryptoService(deps.keyProvider);
  const { keyId: activeKeyId } = await deps.keyProvider.getActiveKey();
  const schema = new SchemaService({ db: deps.db, siteId: deps.siteId });

  const cursorClause: SQL | undefined = opts.cursor ? gt(items.id, opts.cursor) : undefined;
  const rows = await deps.db
    .select(rewriteRowColumns)
    .from(items)
    .where(and(scopeSite(items.siteId, deps.siteId), isNull(items.deletedAt), cursorClause))
    .orderBy(asc(items.id))
    .limit(batchSize);

  // Cache collection name + encrypted-field list per collectionId.
  const collInfo = new Map<string, { name: string; encrypted: string[] }>();
  const resolveColl = async (collectionId: string) => {
    const cached = collInfo.get(collectionId);
    if (cached) return cached;
    const [coll] = await deps.db
      .select({ name: collections.name })
      .from(collections)
      .where(eq(collections.id, collectionId))
      .limit(1);
    const name = coll?.name ?? '';
    const compiled = name ? await schema.getCompiled(name) : null;
    const encrypted = compiled?.fields.filter((f) => f.encrypted).map((f) => f.name) ?? [];
    const info = { name, encrypted };
    collInfo.set(collectionId, info);
    return info;
  };

  const rewrapRow = async (row: RewriteRow): Promise<RewriteOutcome> => {
    const { name, encrypted } = await resolveColl(row.collectionId);
    if (!name || encrypted.length === 0) return 'skipped';

    // Envelope-mode records: the field bodies are DEK-encrypted (not tagged
    // with a KEK version), so KEK rotation rewraps the *wrapped DEK* instead.
    // The wrapped DEK is itself a `{kekId}:` envelope, so the same active-key
    // check applies uniformly.
    if (row.dekWrapped) {
      const { keyId, legacy } = parseEnvelope(row.dekWrapped);
      if (!legacy && keyId === activeKeyId) return 'skipped';
      const dek = await unwrapDek(deps.keyProvider, row.dekWrapped, deps.siteId, row.id);
      const rewrappedDek = await wrapDek(deps.keyProvider, dek, deps.siteId, row.id);
      return writeIfUnchanged(deps.db, deps.siteId, row, { dekWrapped: rewrappedDek });
    }

    const data = (row.data ?? {}) as Record<string, unknown>;
    let changed = false;
    const out = { ...data };

    for (const field of encrypted) {
      const value = out[field];
      if (typeof value !== 'string') continue;
      const { keyId, legacy } = parseEnvelope(value);
      // Already on the active key → skip (idempotent).
      if (!legacy && keyId === activeKeyId) continue;

      const ctx: CryptoContext = { siteId: deps.siteId, collection: name, field, recordId: row.id };
      const plain = await crypto.decrypt(value, ctx);
      out[field] = await crypto.encrypt(plain, ctx);
      changed = true;
    }

    if (!changed) return 'skipped';
    return writeIfUnchanged(deps.db, deps.siteId, row, { data: out });
  };

  let rewrapped = 0;
  let nextCursor: string | null = opts.cursor ?? null;

  for (const row of rows) {
    const outcome = await rewriteWithRetry(deps.db, deps.siteId, row, rewrapRow);
    if (outcome === 'conflict') {
      // Stop before this row; the next run resumes at it.
      return { scanned: rows.length, rewrapped, conflicts: 1, nextCursor };
    }
    if (outcome === 'written') rewrapped += 1;
    nextCursor = row.id;
  }

  return {
    scanned: rows.length,
    rewrapped,
    conflicts: 0,
    nextCursor: rows.length < batchSize ? null : nextCursor,
  };
}

/**
 * Drain the full rewrap by looping batches until the cursor is exhausted.
 * Suitable for a queue job; bounded by `maxBatches` to yield control.
 */
export async function runRewrap(
  deps: RewrapDeps,
  opts: { batchSize?: number; maxBatches?: number } = {},
): Promise<{ scanned: number; rewrapped: number; unreadable: number; done: boolean }> {
  // A row lost to a concurrent write ends the run with `done: false`; the
  // caller polls again (the scan restarts and skips rows already rewrapped).
  const maxBatches = opts.maxBatches ?? 1000;
  const items = await rewrapAllItems(deps, maxBatches, opts.batchSize);
  // Form submissions (#923). Their own budget: a site with many items must not starve them.
  let { scanned, rewrapped } = items;
  // Submissions no configured key can open. They stay as they are; keep the old key if this is not 0.
  let unreadable = 0;
  let cursor: string | null = null;
  for (let i = 0; i < maxBatches; i++) {
    const res = await rewrapSubmissions(deps, { cursor, batchSize: opts.batchSize });
    scanned += res.scanned;
    rewrapped += res.rewrapped;
    unreadable += res.unreadable;
    cursor = res.nextCursor;
    if (cursor === null) return { scanned, rewrapped, unreadable, done: items.done };
  }
  return { scanned, rewrapped, unreadable, done: false };
}

async function rewrapAllItems(
  deps: RewrapDeps,
  maxBatches: number,
  batchSize: number | undefined,
): Promise<{ scanned: number; rewrapped: number; done: boolean }> {
  let cursor: string | null = null;
  let scanned = 0;
  let rewrapped = 0;
  for (let i = 0; i < maxBatches; i++) {
    const res = await rewrapBatch(deps, { cursor, batchSize });
    scanned += res.scanned;
    rewrapped += res.rewrapped;
    if (res.conflicts > 0) return { scanned, rewrapped, done: false };
    cursor = res.nextCursor;
    if (cursor === null) return { scanned, rewrapped, done: true };
  }
  return { scanned, rewrapped, done: false };
}
