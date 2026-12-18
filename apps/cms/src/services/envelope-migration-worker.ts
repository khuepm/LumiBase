import { and, asc, eq, gt, isNull, type SQL } from 'drizzle-orm';
import { collections, items, scopeSite, type Database } from '@lumibase/database';
import type { KeyProvider, QueueProvider } from '@lumibase/runtime';
import { CryptoService, type CryptoContext } from './crypto-service';
import {
  newEnvelopeRecordCipher,
  openEnvelopeRecordCipher,
  sharedRecordCipher,
} from './crypto/record-cipher';
import {
  readEnvelopeSetting,
  writeEnvelopeSetting,
  type MigrationDirection,
} from './crypto/envelope-settings';
import { queuedJobAllowed, type SiteWorkGate } from '../platform/tenant-state';
import { SchemaService } from './schema-service';
import {
  rewriteRowColumns,
  rewriteWithRetry,
  writeIfUnchanged,
  type RewriteOutcome,
  type RewriteRow,
} from './crypto/item-rewrite';
import { jobDbFor } from '../platform/database';

/**
 * Envelope mode migration worker (regulated-content-readiness task 3.6; Req 4.5).
 *
 * When an operator toggles the `encryption.envelope` setting, existing records
 * must be converted to the new mode. This runs as a **background, batched,
 * resumable** job (mirroring the rewrap worker): it walks items by id cursor and
 * re-encrypts each record's encrypted fields under the target cipher
 * (shared-key ⇄ per-record DEK), updating `items.dek_wrapped` accordingly.
 *
 * Idempotent: a record already in the target mode is skipped, so re-running over
 * the same range is a no-op and the job is safe to resume after interruption.
 * Reads stay correct throughout because every record is self-describing.
 *
 * Writes are version-checked (`AND version = <read>`, see
 * `crypto/item-rewrite.ts`) so a concurrent `PATCH` is never overwritten; a
 * row that keeps losing the race ends the batch before it (`conflicts: 1`),
 * the run reports `done: false` and the next run resumes at that row.
 */

export const ENVELOPE_MIGRATION_QUEUE = 'encryption-envelope-migration';

export interface EnvelopeMigrationDeps {
  db: Database;
  siteId: string;
  keyProvider: KeyProvider;
}

export interface MigrationBatchResult {
  scanned: number;
  migrated: number;
  /**
   * Rows left unprocessed because concurrent writes kept winning (0 or 1: the
   * batch stops at such a row and `nextCursor` points just before it).
   */
  conflicts: number;
  /** Pass back as `cursor` to resume; null when the scan is complete. */
  nextCursor: string | null;
}

/** Migrate one batch of items toward `direction`, after `cursor`. */
export async function migrateBatch(
  deps: EnvelopeMigrationDeps,
  direction: MigrationDirection,
  opts: { cursor?: string | null; batchSize?: number } = {},
): Promise<MigrationBatchResult> {
  const batchSize = Math.min(opts.batchSize ?? 100, 500);
  const crypto = new CryptoService(deps.keyProvider);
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
    collInfo.set(collectionId, { name, encrypted });
    return { name, encrypted };
  };

  const migrateRow = async (row: RewriteRow): Promise<RewriteOutcome> => {
    const isEnvelope = !!row.dekWrapped;
    // Already in the target mode → skip (idempotent).
    if (direction === 'to_envelope' && isEnvelope) return 'skipped';
    if (direction === 'to_shared' && !isEnvelope) return 'skipped';

    const { name, encrypted } = await resolveColl(row.collectionId);
    if (!name || encrypted.length === 0) {
      // Nothing encrypted to convert. Clear a stray wrapped DEK if heading to
      // shared mode; otherwise leave the record untouched.
      if (direction === 'to_shared' && isEnvelope) {
        return writeIfUnchanged(deps.db, deps.siteId, row, { dekWrapped: null });
      }
      return 'skipped';
    }

    const data = (row.data ?? {}) as Record<string, unknown>;
    const out = { ...data };

    if (direction === 'to_envelope') {
      const reader = sharedRecordCipher(crypto);
      const writer = await newEnvelopeRecordCipher(deps.keyProvider, deps.siteId, row.id);
      for (const field of encrypted) {
        const value = out[field];
        if (typeof value !== 'string') continue;
        const ctx: CryptoContext = { siteId: deps.siteId, collection: name, field, recordId: row.id };
        const plain = await reader.decrypt(value, ctx);
        out[field] = await writer.encrypt(plain, ctx);
      }
      return writeIfUnchanged(deps.db, deps.siteId, row, { data: out, dekWrapped: writer.wrappedDek });
    }

    const reader = await openEnvelopeRecordCipher(
      deps.keyProvider,
      deps.siteId,
      row.id,
      row.dekWrapped!,
    );
    const writer = sharedRecordCipher(crypto);
    for (const field of encrypted) {
      const value = out[field];
      if (typeof value !== 'string') continue;
      const ctx: CryptoContext = { siteId: deps.siteId, collection: name, field, recordId: row.id };
      const plain = await reader.decrypt(value, ctx);
      out[field] = await writer.encrypt(plain, ctx);
    }
    return writeIfUnchanged(deps.db, deps.siteId, row, { data: out, dekWrapped: null });
  };

  let migrated = 0;
  let nextCursor: string | null = opts.cursor ?? null;

  for (const row of rows) {
    const outcome = await rewriteWithRetry(deps.db, deps.siteId, row, migrateRow);
    if (outcome === 'conflict') {
      // Stop before this row; the next run resumes at it.
      return { scanned: rows.length, migrated, conflicts: 1, nextCursor };
    }
    if (outcome === 'written') migrated += 1;
    nextCursor = row.id;
  }

  return {
    scanned: rows.length,
    nextCursor: rows.length < batchSize ? null : nextCursor,
    conflicts: 0,
    migrated,
  };
}

/**
 * Drain the migration for a site by looping batches, persisting progress to the
 * `encryption.envelope` setting after each batch (so the UI can show status and
 * a crashed run resumes from the stored cursor). Bounded by `maxBatches`.
 */
export async function runEnvelopeMigration(
  deps: EnvelopeMigrationDeps,
  opts: { batchSize?: number; maxBatches?: number } = {},
): Promise<{ scanned: number; migrated: number; done: boolean }> {
  const setting = await readEnvelopeSetting(deps.db, deps.siteId);
  const direction: MigrationDirection =
    setting.migration.direction ?? (setting.enabled ? 'to_envelope' : 'to_shared');

  const maxBatches = opts.maxBatches ?? 1000;
  let cursor: string | null = setting.migration.cursor;
  let scanned = 0;
  let migrated = setting.migration.processed;
  let batchMigrated = 0;

  for (let i = 0; i < maxBatches; i++) {
    const res = await migrateBatch(deps, direction, { cursor, batchSize: opts.batchSize });
    scanned += res.scanned;
    migrated += res.migrated;
    batchMigrated += res.migrated;
    cursor = res.nextCursor;

    // A conflicted row keeps the run open: persist the cursor just before it
    // and return `done: false` so the queue / poller runs again.
    const done = cursor === null && res.conflicts === 0;
    await writeEnvelopeSetting(deps.db, deps.siteId, {
      ...setting,
      migration: {
        direction,
        status: done ? 'completed' : 'running',
        cursor,
        processed: migrated,
        startedAt: setting.migration.startedAt ?? new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    });
    if (done) return { scanned, migrated: batchMigrated, done: true };
    if (res.conflicts > 0) return { scanned, migrated: batchMigrated, done: false };
  }
  return { scanned, migrated: batchMigrated, done: false };
}

/** Long-lived runtime consumer (Docker/Node) that drains pending migrations. */
export function registerEnvelopeMigrationWorker(
  deps: Omit<EnvelopeMigrationDeps, 'siteId'> & { queue?: QueueProvider; tenantGate?: SiteWorkGate },
): void {
  deps.queue?.process<{ siteId?: string }>(ENVELOPE_MIGRATION_QUEUE, async (job) => {
    const siteId = job.data?.siteId;
    if (!siteId) return;
    // The cursor is persisted per batch, so a migration dropped here resumes
    // from where it stopped when it is requested again.
    if (!(await queuedJobAllowed(deps.tenantGate, ENVELOPE_MIGRATION_QUEUE, siteId, 'maintain'))) return;
    await runEnvelopeMigration({ db: await jobDbFor(deps.db, siteId), siteId, keyProvider: deps.keyProvider });
  });
}
