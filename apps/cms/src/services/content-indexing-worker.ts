import {
  type CacheProvider,
  searchIndexName,
  defaultIndexSettings,
  type QueueProvider,
  type SearchProvider,
} from '@lumibase/runtime';
import { collections, fields, items, scopeSite, type Database } from '@lumibase/database';
import { formatSafeError } from '@lumibase/contracts/utils';
import { and, eq, sql } from 'drizzle-orm';
import { buildSearchDocument, withoutFields, type SearchLocalization } from './search-document';
import { queuedJobAllowed, type SiteWorkGate } from '../platform/tenant-state';
import { retrievalEmbeddingDeferralsTotal } from '../routes/metrics';
import { MAX_RECONCILE_BATCH, sha256Hex, type ReconcileBatchResult, type RetrievalIndexerDeps } from './retrieval-index';
import { reconcileItemsInUsageScope } from './retrieval-indexer';
import { jobDbFor } from '../platform/database';

/**
 * Content indexing worker (search).
 *
 * ItemService enqueues `search:index` / `search:remove` jobs on the
 * `content-indexing` queue on every create/update/soft-delete. Without a
 * consumer those jobs pile up and the search index never reflects content
 * changes — this worker is that consumer for long-lived runtimes (Docker/Node).
 * Cloudflare Workers wire the same handler through their queue consumer export.
 *
 * Tenant isolation: the physical index name is always `{siteId}__{collection}`
 * (see `searchIndexName`), built from the `siteId` carried in the payload.
 *
 * Ordering (#857): jobs are applied as they arrive and a failed job is retried
 * later, after newer jobs for the same item may already have run. So before a
 * `search:index` snapshot is written, the worker re-reads the item row: a
 * deleted or missing item is removed from the index instead (delete wins), and
 * a snapshot whose `dataHash` no longer matches the stored data is skipped —
 * the write that changed the data enqueued its own, newer job. A legacy job
 * without `dataHash` is applied only when its data equals the stored data.
 */

export const CONTENT_INDEXING_QUEUE = 'content-indexing';

/**
 * Retrieval-only job: reconcile the chunks of several items of one collection
 * together, so their new text is embedded in as few provider requests as
 * possible. Enqueued once per bulk write (its `search:index` jobs then carry
 * `retrievalBatched`), and with a delay for items an embedding budget refusal
 * deferred. At most {@link MAX_RECONCILE_BATCH} ids per job.
 */
export const RETRIEVAL_RECONCILE_JOB = 'retrieval:reconcile';

export interface RetrievalReconcileJob {
  siteId: string;
  collection: string;
  ids: string[];
  /** Deferral number in a budget-refusal chain; absent on a bulk-write job. */
  attempt?: number;
  /**
   * Epoch ms before which the refusing window has not reset. A delivery
   * capped at 12 h can arrive earlier: it is re-enqueued for the rest of the
   * wait without reconciling and without spending an attempt.
   */
  notBefore?: number;
  /** Early deliveries already sent back to wait; bounded by {@link MAX_RETRIEVAL_EARLY_WAITS}. */
  waits?: number;
}

/**
 * Early deliveries a deferred job is sent back for before it runs anyway. Two
 * suffice for a 24 h wait under the 12 h delivery cap; the bound only matters
 * for a queue that does not honour delays, where it stops a hot loop.
 */
export const MAX_RETRIEVAL_EARLY_WAITS = 3;

/** Cloudflare Queues accept a delivery delay of at most 12 hours. */
export const MAX_RETRIEVAL_DEFER_SECONDS = 43_200;

export interface SearchIndexJob {
  siteId: string;
  collection: string;
  id: string;
  data: Record<string, unknown>;
  /**
   * `searchSnapshotHash` of the item's stored `data` (as persisted, i.e. with
   * encrypted fields still encrypted) at the write that produced `data`.
   * Optional so jobs enqueued before #857 still drain.
   */
  dataHash?: string;
  /**
   * The record was encrypted with its own key. When the row no longer has one it
   * was crypto-shredded: the document is removed instead of written.
   */
  envelope?: boolean;
  /**
   * The write was part of a bulk operation that also enqueued a
   * `retrieval:reconcile` job for it: the retrieval index is left to that job.
   */
  retrievalBatched?: boolean;
  /**
   * The collection's languages at the time of the write (#1164 LM7). Present
   * when the collection has translatable content; the document then carries
   * per-language text.
   */
  l10n?: SearchLocalization;
}

export interface SearchRemoveJob {
  siteId: string;
  collection: string;
  id: string;
}

export interface ContentIndexingWorkerDeps {
  /** System-scope connection: a queue carries jobs of several sites. */
  db?: Database;
  search?: SearchProvider;
  queue?: QueueProvider;
  /** Tenant state gate (`platform/tenant-state.ts`); ungated when absent. */
  tenantGate?: SiteWorkGate;
  /**
   * Retrieval chunk index (ADR-016, R03). When set, every job for an item also
   * reconciles that item's chunks with its current row. A failure fails the
   * job, so the queue retries it (B181).
   */
  retrieval?: RetrievalIndexerDeps;
}

/** The item's current stored state, or `null` when the row no longer exists. */
export interface CurrentItemState {
  data: unknown;
  deletedAt: Date | null;
  /** The record's wrapped key; `null` when it has none. */
  dekWrapped?: string | null;
  /** Encrypted fields of the collection now: never part of the document. */
  encryptedFields?: string[];
}

export type CurrentItemReader = (ref: SearchRemoveJob) => Promise<CurrentItemState | null>;

/** Canonical JSON: object keys sorted, so jsonb key order never changes the hash. */
function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    const entries = Object.keys(obj)
      .filter((key) => obj[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(obj[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Fingerprint of an item's stored `data`. Producer and consumer both hash the
 * persisted form, so the worker can tell whether a snapshot still describes the
 * row without decrypting anything.
 */
export async function searchSnapshotHash(storedData: unknown): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonicalJson(storedData)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Reads the item row by `(siteId, collection name, id)`, site-scoped on both tables. */
export function dbCurrentItemReader(db: Database): CurrentItemReader {
  return async ({ siteId, collection, id }) => {
    const [row] = await db
      .select({
        data: items.data,
        deletedAt: items.deletedAt,
        dekWrapped: items.dekWrapped,
        encryptedFields: sql<string[]>`(
          SELECT coalesce(json_agg(${fields.name}), '[]'::json) FROM ${fields}
          WHERE ${fields.siteId} = ${collections.siteId} AND ${fields.collectionId} = ${collections.id} AND ${fields.encrypted}
        )`,
      })
      .from(items)
      .innerJoin(collections, eq(collections.id, items.collectionId))
      .where(
        and(
          scopeSite(items.siteId, siteId),
          scopeSite(collections.siteId, siteId),
          eq(collections.name, collection),
          eq(items.id, id),
        ),
      )
      .limit(1);
    return row ?? null;
  };
}

export interface ContentIndexingWorkerOptions {
  /**
   * Index names already configured. Pass a long-lived set when this function
   * runs more than once per process: the Workers consumer registers per batch,
   * and a fresh set each time re-applied the settings on every batch (#863).
   * Defaults to a new set, which is right for a register-once runtime.
   */
  configured?: Set<string>;
}

/**
 * Tracks index names this process has already configured, so settings
 * (stop words, typo tolerance, …) are applied once per index rather than on
 * every document. `configureIndex` is idempotent, so a missed entry only costs
 * a redundant settings call.
 */
export function makeConfiguredSet(): Set<string> {
  return new Set<string>();
}

export async function ensureConfigured(
  search: SearchProvider,
  indexName: string,
  configured: Set<string>,
): Promise<void> {
  if (configured.has(indexName)) return;
  await search.configureIndex(indexName, defaultIndexSettings());
  configured.add(indexName);
}

/**
 * Process one `search:index` job: configure the tenant index (once) and upsert
 * the enriched document. With `readCurrent`, a snapshot of a deleted item
 * removes it instead, and a stale snapshot is skipped (#857).
 */
export async function processSearchIndexJob(
  search: SearchProvider,
  payload: SearchIndexJob,
  configured: Set<string>,
  readCurrent?: CurrentItemReader,
): Promise<void> {
  let { data, l10n } = payload;
  if (readCurrent) {
    const current = await readCurrent({ siteId: payload.siteId, collection: payload.collection, id: payload.id });
    if (!current || current.deletedAt || (payload.envelope && current.dekWrapped === null)) {
      await processSearchRemoveJob(search, payload);
      return;
    }
    if (payload.dataHash !== undefined) {
      if (payload.dataHash !== (await searchSnapshotHash(current.data))) return;
    } else if (canonicalJson(payload.data) !== canonicalJson(current.data)) {
      // Legacy job (enqueued before #857, no hash). Its snapshot is provably
      // current only when it equals the stored data; otherwise the item changed
      // since (or has encrypted fields, which this worker cannot decrypt) and
      // the old snapshot could overwrite a newer entry. Drop it; the next edit or
      // `lumibase reindex` brings the entry up to date. Never log the data.
      console.warn('[content-indexing] dropped legacy search:index job that no longer matches the item', {
        siteId: payload.siteId,
        collection: payload.collection,
        id: payload.id,
      });
      return;
    }
    // A job queued before encrypted fields were left out still carries them.
    const encrypted = new Set(current.encryptedFields ?? []);
    if (encrypted.size > 0) {
      const kept = (names: string[]) => names.filter((name) => !encrypted.has(name));
      data = withoutFields(data, encrypted);
      if (l10n) l10n = { ...l10n, fields: kept(l10n.fields), blocks: kept(l10n.blocks), plain: kept(l10n.plain) };
    }
  }
  const indexName = searchIndexName(payload.siteId, payload.collection);
  await ensureConfigured(search, indexName, configured);
  await search.index(indexName, [
    buildSearchDocument(payload.collection, payload.id, data, l10n),
  ]);
}

/**
 * Process one `search:remove` job: drop the document from the tenant index.
 */
export async function processSearchRemoveJob(
  search: SearchProvider,
  payload: SearchRemoveJob,
): Promise<void> {
  const indexName = searchIndexName(payload.siteId, payload.collection);
  await search.delete(indexName, [payload.id]);
}

/** Split ids into `retrieval:reconcile` payloads of at most {@link MAX_RECONCILE_BATCH}. */
export function retrievalReconcileJobs(siteId: string, collection: string, ids: readonly string[]): RetrievalReconcileJob[] {
  const unique = [...new Set(ids)];
  const jobs: RetrievalReconcileJob[] = [];
  for (let at = 0; at < unique.length; at += MAX_RECONCILE_BATCH) {
    jobs.push({ siteId, collection, ids: unique.slice(at, at + MAX_RECONCILE_BATCH) });
  }
  return jobs;
}

/** Deliveries of one deferred `retrieval:reconcile` chain before it is dropped. */
export const MAX_RETRIEVAL_DEFERRALS = 4;

/** Key of an item's pending-deferral marker; the site id is colon-segment 2 (CF counter routing). */
async function deferralKey(siteId: string, collection: string, id: string): Promise<string> {
  return `eqd:${siteId}:${(await sha256Hex(`${collection}\u0000${id}`)).slice(0, 32)}`;
}

/**
 * Claims the pending-deferral marker of each item; returns the ids not already
 * pending. The marker is a counter held at 1 while a deferral is pending:
 * claim and release both use `increment` only (on Cloudflare `delete` goes to
 * KV and never reaches the Durable Object counter). A losing claim undoes its
 * own increment. A counter that fails claims nothing and keeps every id: the
 * attempt cap still bounds the chain, so deduplication may fail open.
 */
async function claimDeferrals(
  cache: CacheProvider | undefined,
  siteId: string,
  collection: string,
  ids: readonly string[],
  ttlSeconds: number,
): Promise<string[]> {
  if (!cache) return [...ids];
  const fresh: string[] = [];
  for (const id of ids) {
    try {
      const key = await deferralKey(siteId, collection, id);
      const value = await cache.increment(key, 1, { ttl: ttlSeconds });
      if (typeof value === 'number' && value > 1) {
        await cache.increment(key, -1, { ttl: ttlSeconds }).catch(() => undefined);
        continue;
      }
      // A marker that drifted below zero (a release without its claim) is reset to 1.
      if (typeof value === 'number' && value < 1) await cache.increment(key, 1 - value, { ttl: ttlSeconds }).catch(() => undefined);
    } catch {
      // Fall through: enqueue it; the attempt cap bounds the chain.
    }
    fresh.push(id);
  }
  return fresh;
}

/** Releases the markers of a deferred job that is running now, so a new refusal can defer it again. */
async function releaseDeferrals(cache: CacheProvider | undefined, job: RetrievalReconcileJob): Promise<void> {
  if (!cache || !job.attempt) return;
  for (const id of job.ids) {
    try {
      await cache.increment(await deferralKey(job.siteId, job.collection, id), -1);
    } catch {
      // The marker expires with its TTL.
    }
  }
}

/**
 * Items an embedding budget refusal left without vectors. Their current
 * revision is already indexed lexically (`reconcileRetrievalItems`), so this
 * only fills in vectors later. The job is NOT failed (a queue retry seconds
 * later would be refused again, in a loop):
 *
 *  - a refusal waiting cannot help (a limit of 0, or one call larger than the
 *    whole daily budget) is dropped;
 *  - otherwise the items are re-enqueued once, delayed to the window reset
 *    plus jitter (at most 12 h), at most {@link MAX_RETRIEVAL_DEFERRALS} times
 *    in a chain, and only items that are not already pending (one marker per
 *    item in the runtime cache), so a PATCH loop adds no messages.
 *
 * Every outcome is logged and counted in `lumibase_retrieval_embedding_deferrals_total`.
 */
async function deferRetrieval(
  queue: QueueProvider,
  cache: CacheProvider | undefined,
  source: RetrievalReconcileJob,
  deferred: NonNullable<ReconcileBatchResult['deferred']>,
): Promise<void> {
  const { siteId, collection } = source;
  const { error, ids } = deferred;
  const retryAfter = error.retryAfterSeconds;
  const attempt = (source.attempt ?? 0) + 1;
  const log = (outcome: 'requeued' | 'deduplicated' | 'dropped' | 'exhausted', count: number) => {
    if (count === 0) return;
    retrievalEmbeddingDeferralsTotal.inc({ outcome }, count);
    console.warn('[content-indexing] retrieval embedding refused by the site budget; items indexed without vectors', {
      code: error.code, siteId, collection, items: count, outcome, attempt, retryAfterSeconds: retryAfter ?? null,
    });
  };
  if (retryAfter === undefined) return log('dropped', ids.length);
  if (attempt > MAX_RETRIEVAL_DEFERRALS) return log('exhausted', ids.length);
  // Jitter after the window reset, never cut by the 12 h delivery cap: the job
  // carries `notBefore` and waits again if it is delivered earlier.
  const jitter = Math.floor(Math.random() * Math.min(300, Math.max(1, Math.ceil(retryAfter / 10))));
  const waitSeconds = Math.max(retryAfter, 1) + jitter;
  const notBefore = Date.now() + waitSeconds * 1000;
  const delaySeconds = Math.min(waitSeconds, MAX_RETRIEVAL_DEFER_SECONDS);
  const fresh = await claimDeferrals(cache, siteId, collection, ids, waitSeconds + 600);
  log('deduplicated', ids.length - fresh.length);
  for (const job of retrievalReconcileJobs(siteId, collection, fresh)) {
    try {
      await queue.enqueue(CONTENT_INDEXING_QUEUE, RETRIEVAL_RECONCILE_JOB, { ...job, attempt, notBefore, waits: 0 }, { delay: delaySeconds * 1000 });
    } catch (err) {
      await releaseDeferrals(cache, { ...job, attempt });
      throw err;
    }
  }
  log('requeued', fresh.length);
}

/**
 * Registers the content-indexing consumer on a long-lived runtime (Docker/Node).
 * No-op when there is no queue or no search provider configured.
 */
export function registerContentIndexingWorker(
  deps: ContentIndexingWorkerDeps,
  options: ContentIndexingWorkerOptions = {},
): void {
  const { queue, search, retrieval } = deps;
  // A pgvector-only retrieval deployment has no Meilisearch but still needs the jobs.
  if (!queue || (!search && !retrieval)) return;

  const configured = options.configured ?? makeConfiguredSet();
  const defaultReader = deps.db ? dbCurrentItemReader(deps.db) : undefined;
  // The re-read runs on the job's own site database (#1110). Unless a
  // resolver routes the site elsewhere this is the one reader built above.
  const readerFor = async (siteId: string): Promise<CurrentItemReader | undefined> => {
    if (!deps.db) return undefined;
    const db = await jobDbFor(deps.db, siteId);
    return db === deps.db ? defaultReader : dbCurrentItemReader(db);
  };

  queue.process<SearchIndexJob | SearchRemoveJob | RetrievalReconcileJob>(CONTENT_INDEXING_QUEUE, async (job) => {
    if (!(await queuedJobAllowed(deps.tenantGate, CONTENT_INDEXING_QUEUE, job.data.siteId, 'maintain'))) return;
    try {
      if (search && job.name === 'search:index') {
        const data = job.data as SearchIndexJob;
        await processSearchIndexJob(search, data, configured, await readerFor(data.siteId));
      } else if (search && job.name === 'search:remove') {
        await processSearchRemoveJob(search, job.data as SearchRemoveJob);
      }
      if (!retrieval) return;
      let target: RetrievalReconcileJob | null = null;
      if (job.name === RETRIEVAL_RECONCILE_JOB) {
        target = job.data as RetrievalReconcileJob;
      } else if (job.name === 'search:remove' || (job.name === 'search:index' && !(job.data as SearchIndexJob).retrievalBatched)) {
        const { siteId, collection, id } = job.data as SearchRemoveJob;
        target = { siteId, collection, ids: [id] };
      }
      if (!target) return;
      if (target.notBefore !== undefined && target.notBefore > Date.now() && (target.waits ?? 0) < MAX_RETRIEVAL_EARLY_WAITS) {
        // Delivered before its window reset (12 h delivery cap): wait again, same attempt.
        const remaining = Math.ceil((target.notBefore - Date.now()) / 1000);
        await queue.enqueue(CONTENT_INDEXING_QUEUE, RETRIEVAL_RECONCILE_JOB, { ...target, waits: (target.waits ?? 0) + 1 }, {
          delay: Math.min(remaining, MAX_RETRIEVAL_DEFER_SECONDS) * 1000,
        });
        return;
      }
      await releaseDeferrals(retrieval.cache, target);
      const indexer = retrieval.forSite ? await retrieval.forSite(target.siteId) : retrieval;
      const result = await reconcileItemsInUsageScope(indexer, target.siteId, target.collection, target.ids);
      if (result.deferred) await deferRetrieval(queue, retrieval.cache, target, result.deferred);
    } catch (err) {
      // Indexing is non-critical to content correctness; log and let the queue
      // apply its own retry policy rather than crashing the worker.
      console.error('[content-indexing] job failed', {
        job: job.name,
        err: formatSafeError(err),
      });
      throw err;
    }
  });
}
