import { searchIndexName, type QueueProvider, type SearchProvider } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import { queueAccepts } from './queue-routing';

/**
 * Removal of an item's document from the search engine on the paths that must
 * not leave a copy behind: erasure, retention and crypto-shredding.
 *
 * An ordinary delete leaves this to the queue and only logs a failure. Here the
 * caller has to know the outcome, so the engine is asked directly, and a
 * `search:remove` job is enqueued as well: it is retried, it runs after an
 * index job already waiting for the same item, and it removes the item's
 * retrieval chunks. Never throws; the outcome is recorded in the report.
 */

export interface SearchRemovalReport {
  /** Items whose removal the engine accepted. */
  removed: number;
  /** Items left to the queue only: no engine is configured where this ran. */
  queued: number;
  /** Items for which neither an engine nor a queue is configured: there is no index to clean. */
  skipped: number;
  /** Ids of items whose removal was not confirmed. */
  failed: string[];
}

export const newSearchRemovalReport = (): SearchRemovalReport => ({ removed: 0, queued: 0, skipped: 0, failed: [] });

/** Most ids written to one audit entry. */
const MAX_AUDITED_IDS = 100;

/** Counts, and the ids still to remove, for an audit entry. Item ids only, never content. */
export function auditSearchRemoval(report: SearchRemovalReport): Record<string, unknown> {
  return {
    removed: report.removed,
    queued: report.queued,
    skipped: report.skipped,
    failed: report.failed.length,
    ...(report.failed.length > 0 ? { failedIds: report.failed.slice(0, MAX_AUDITED_IDS) } : {}),
  };
}

export async function removeFromSearch(
  deps: { search?: SearchProvider; queue?: QueueProvider; siteId: string },
  collection: string,
  id: string,
  report: SearchRemovalReport,
): Promise<void> {
  const { search, siteId } = deps;
  const log = (step: string, err: unknown) =>
    console.error(`[search-removal] ${step} failed`, { siteId, collection, id, err: formatSafeError(err) });
  let ok = true;
  let queued = false;
  if (search) {
    try {
      await search.delete(searchIndexName(siteId, collection), [id]);
    } catch (err) {
      ok = false;
      log('delete', err);
    }
  }
  if (queueAccepts(deps.queue, 'content-indexing')) {
    try {
      await deps.queue.enqueue('content-indexing', 'search:remove', { siteId, collection, id });
      queued = true;
    } catch (err) {
      ok = false;
      log('enqueue', err);
    }
  }
  if (!ok) report.failed.push(id);
  else if (search) report.removed += 1;
  else if (queued) report.queued += 1;
  else report.skipped += 1;
}
