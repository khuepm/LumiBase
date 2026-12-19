/**
 * Retention of field co-editing data (#854): the hourly sweep that removes
 * what no editor can use any more. Runs on the SYSTEM connection across all
 * sites (`serve.ts` hourly at :29 under a leader lock; Workers from the hourly
 * Cron Trigger, `cloudflare-cron-parity.ts`).
 *
 * A document counts as idle once nothing happened to it for
 * {@link COEDIT_IDLE_RETENTION_DAYS}: no checkpoint, compaction or re-seed
 * (`updated_at`) and no pending update (`created_at`). Only idle documents
 * are touched, and only in two ways:
 *
 *  1. **Deleted, when their target is gone** — the content version no longer
 *     exists, the field was removed or is no longer `richtext`, or the item is
 *     in the trash with nothing pending. Pending updates of a document whose
 *     version or field is gone can never be stored anywhere; the deletion is
 *     recorded in the activity log (`coedit.expired`) with what it dropped. A
 *     trashed item with pending updates is kept: restoring it lets the next
 *     editor's checkpoint store them.
 *  2. **Re-seeded, when their history outgrew their content** — a document
 *     with nothing pending whose state is over `COEDIT_LIMITS.compactAboveBytes`
 *     is replaced by a fresh seed of the stored value, as a new generation:
 *     the item already holds everything, so only Yjs history (tombstones) is
 *     dropped. The row itself stays, so a document's generation never goes
 *     back (a deleted and re-created row would restart at 1, and an editor
 *     still holding the old lineage would merge two histories).
 *
 * One thing is not tied to idleness: documents of a field that became
 * encrypted or classified (`coedit-purge.ts`, #916) are removed on every pass,
 * however recent. `SchemaService.updateField` and `CoEditService` already
 * purge them in the request that notices; this pass is the safety net for a
 * field protected by any other path.
 *
 * Other pending updates of a live document are never dropped by the sweep: a
 * checkpoint must run as a person (permissions, validation), so they wait for
 * the next editor (`CoEditService.open`).
 *
 * Safe under overlap (Workers runs it without a lock): each document is
 * handled in its own transaction that locks the row (the same lock every
 * co-editing request takes) and re-checks idleness and pending updates after
 * the lock, so it never races a request that is storing an update.
 */
import { COEDIT_LIMITS } from '@lumibase/contracts/coedit';
import { activity, coeditDocuments, coeditUpdates, type Database } from '@lumibase/database';
import { and, count, eq, max, sql } from 'drizzle-orm';
import { purgeCoEditDocumentsOfField } from './coedit-purge';
import { hashFieldValue, seedState } from './coedit-service';
import { runSiteTransaction } from './rls-transaction';
import { andSiteScope, type SiteScope } from '../platform/site-scope';

/** Days without any activity after which a co-edit document is idle. */
export const COEDIT_IDLE_RETENTION_DAYS = 30;

/** Documents handled per pass (the next pass continues). */
const BATCH = 200;

export interface CoEditRetentionSummary {
  /** Documents deleted because their target is gone. */
  readonly expired: number;
  /** Idle documents re-seeded to drop history. */
  readonly reseeded: number;
  /** Documents removed because their field is now encrypted or classified. */
  readonly purged: number;
}

type Reason = 'version-gone' | 'field-gone' | 'item-trashed';

interface Candidate {
  id: string;
  siteId: string;
  collection: string | null;
  itemId: string;
  versionKey: string;
  field: string;
  locale: string;
  reason: Reason | null;
}

function rowsOf<T>(result: unknown): T[] {
  if (Array.isArray(result)) return result as T[];
  return ((result as { rows?: T[] }).rows ?? []) as T[];
}

export async function sweepCoEditRetention(
  deps: { db: Database; scope?: SiteScope },
  now: Date = new Date(),
  idleDays: number = COEDIT_IDLE_RETENTION_DAYS,
): Promise<CoEditRetentionSummary> {
  const cutoff = new Date(now.getTime() - idleDays * 86_400_000);
  const cutoffSql = cutoff.toISOString();
  const purged = await purgeProtectedFields(deps);
  // Idle documents whose target is gone, or whose state is large enough to
  // be worth re-seeding. Pending updates count as activity.
  const candidates = rowsOf<{
    id: string;
    site_id: string;
    collection: string | null;
    item_id: string;
    version_key: string;
    field: string;
    locale: string;
    reason: Reason | null;
  }>(
    await deps.db.execute(sql`
      SELECT d.id, d.site_id, c.name AS collection, d.item_id, d.version_key, d.field, d.locale,
             CASE
               WHEN d.version_key <> '' AND NOT EXISTS (
                 SELECT 1 FROM lumibase_content_versions v
                  WHERE v.site_id = d.site_id AND v.collection_id = d.collection_id
                    AND v.item_id = d.item_id AND v.key = d.version_key
               ) THEN 'version-gone'
               WHEN NOT EXISTS (
                 SELECT 1 FROM lumibase_fields f
                  WHERE f.site_id = d.site_id AND f.collection_id = d.collection_id
                    AND f.name = d.field AND f.type = 'richtext'
               ) THEN 'field-gone'
               WHEN EXISTS (
                 SELECT 1 FROM lumibase_items i
                  WHERE i.site_id = d.site_id AND i.id = d.item_id AND i.deleted_at IS NOT NULL
               ) THEN 'item-trashed'
               ELSE NULL
             END AS reason
        FROM lumibase_coedit_documents d
        LEFT JOIN lumibase_collections c ON c.id = d.collection_id
       WHERE d.updated_at < ${cutoffSql}::timestamp
         AND NOT EXISTS (
           SELECT 1 FROM lumibase_coedit_updates u
            WHERE u.document_id = d.id AND u.created_at >= ${cutoffSql}::timestamp
         )${andSiteScope(sql`d.site_id`, deps.scope)}
       ORDER BY d.updated_at
       LIMIT ${BATCH}
    `),
  );

  let expired = 0;
  let reseeded = 0;
  for (const row of candidates) {
    const candidate: Candidate = {
      id: row.id,
      siteId: row.site_id,
      collection: row.collection,
      itemId: row.item_id,
      versionKey: row.version_key,
      field: row.field,
      locale: row.locale,
      reason: row.reason,
    };
    const outcome = await runSiteTransaction(deps.db, candidate.siteId, (tx) =>
      handle(tx as unknown as Database, candidate, cutoff, now),
    );
    if (outcome === 'expired') expired += 1;
    else if (outcome === 'reseeded') reseeded += 1;
  }
  return { expired, reseeded, purged };
}

/**
 * Remove the documents of every field that is now encrypted or classified,
 * idle or not: they hold a protected value in clear.
 */
async function purgeProtectedFields(deps: { db: Database; scope?: SiteScope }): Promise<number> {
  const targets = rowsOf<{ site_id: string; collection_id: string; collection: string | null; field: string }>(
    await deps.db.execute(sql`
      SELECT DISTINCT d.site_id, d.collection_id, c.name AS collection, d.field
        FROM lumibase_coedit_documents d
        JOIN lumibase_fields f
          ON f.site_id = d.site_id AND f.collection_id = d.collection_id AND f.name = d.field
        LEFT JOIN lumibase_collections c ON c.id = d.collection_id
       WHERE (f.encrypted = true OR f.classification <> 'none')${andSiteScope(sql`d.site_id`, deps.scope)}
       LIMIT ${BATCH}
    `),
  );
  let purged = 0;
  for (const target of targets) {
    const outcome = await runSiteTransaction(deps.db, target.site_id, (tx) =>
      purgeCoEditDocumentsOfField(tx as unknown as Database, {
        siteId: target.site_id,
        collectionId: target.collection_id,
        collection: target.collection,
        field: target.field,
        userId: null,
      }),
    );
    purged += outcome.documents;
  }
  return purged;
}

async function handle(db: Database, doc: Candidate, cutoff: Date, now: Date): Promise<'expired' | 'reseeded' | 'kept'> {
  // The lock every co-editing request takes first; what follows is read after it.
  const [row] = await db
    .select()
    .from(coeditDocuments)
    .where(and(eq(coeditDocuments.siteId, doc.siteId), eq(coeditDocuments.id, doc.id)))
    .for('update');
  if (!row || row.updatedAt >= cutoff) return 'kept';
  const [pending] = await db
    .select({ n: count(), latest: max(coeditUpdates.createdAt) })
    .from(coeditUpdates)
    .where(and(eq(coeditUpdates.siteId, doc.siteId), eq(coeditUpdates.documentId, doc.id)));
  const pendingCount = Number(pending?.n ?? 0);
  if (pending?.latest && pending.latest >= cutoff) return 'kept';

  if (doc.reason === 'version-gone' || doc.reason === 'field-gone' || (doc.reason === 'item-trashed' && pendingCount === 0)) {
    await db.delete(coeditDocuments).where(and(eq(coeditDocuments.siteId, doc.siteId), eq(coeditDocuments.id, doc.id)));
    if (pendingCount > 0) {
      await db.insert(activity).values({
        siteId: doc.siteId,
        action: 'coedit.expired',
        userId: null,
        collection: doc.collection,
        itemId: doc.itemId,
        comment: 'A co-editing document whose field or content version no longer exists was removed with updates that could not be stored.',
        payload: {
          field: doc.field,
          version: doc.versionKey || null,
          locale: doc.locale || null,
          reason: doc.reason,
          discarded: pendingCount,
          generation: row.generation,
        },
      });
    }
    return 'expired';
  }
  if (doc.reason !== null || pendingCount > 0 || row.state.byteLength <= COEDIT_LIMITS.compactAboveBytes) return 'kept';

  // Live, idle, nothing pending, large: the item holds everything; keep the
  // row (and its generation), drop the history.
  const value = await storedValue(db, doc);
  if (value === undefined) return 'kept';
  const valueHash = await hashFieldValue(value);
  const fresh = seedState(value, valueHash);
  if (fresh.byteLength >= row.state.byteLength) return 'kept';
  await db
    .update(coeditDocuments)
    .set({ generation: row.generation + 1, state: fresh, projectedHash: valueHash, updatedAt: now })
    .where(and(eq(coeditDocuments.siteId, doc.siteId), eq(coeditDocuments.id, doc.id)));
  // Rows of older generations (none are expected) are unusable after a bump.
  await db.delete(coeditUpdates).where(and(eq(coeditUpdates.siteId, doc.siteId), eq(coeditUpdates.documentId, doc.id)));
  return 'reseeded';
}

/** The stored field value (raw JSON), or `undefined` when the target vanished meanwhile. */
async function storedValue(db: Database, doc: Candidate): Promise<unknown> {
  const rows = rowsOf<{ value: unknown }>(
    doc.versionKey
      ? await db.execute(sql`
          SELECT v.data -> ${doc.field} AS value FROM lumibase_content_versions v
            JOIN lumibase_coedit_documents d ON d.id = ${doc.id}
           WHERE v.site_id = ${doc.siteId} AND v.collection_id = d.collection_id
             AND v.item_id = ${doc.itemId} AND v.key = ${doc.versionKey}`)
      : await db.execute(sql`
          SELECT i.data -> ${doc.field} AS value FROM lumibase_items i
           WHERE i.site_id = ${doc.siteId} AND i.id = ${doc.itemId} AND i.deleted_at IS NULL`),
  );
  if (rows.length === 0) return undefined;
  return rows[0]!.value ?? null;
}
