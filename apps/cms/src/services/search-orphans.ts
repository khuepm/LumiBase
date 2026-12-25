import { and, eq, inArray, isNull } from 'drizzle-orm';
import { collections, items, scopeSite, type Database } from '@lumibase/database';
import { searchIndexName, type SearchProvider } from '@lumibase/runtime';

/**
 * The second half of a reindex: remove every document of a collection whose
 * item is not live (deleted, in the trash, or never there). It reads the ids
 * the index holds, one page per call, and asks the database which are live. A
 * live item's document is never removed.
 *
 * The engine applies a delete some time after accepting it, and other writers
 * use the index meanwhile, so positions can move between two pages. The offset
 * moves past the documents that stay, and a pass over several pages that
 * removed something, or saw the index shrink, is followed by another: the scan
 * is `complete` only when a whole pass found nothing to remove, or when one
 * page held the whole index.
 */

/** Passes before giving up on an index that keeps changing. */
export const MAX_ORPHAN_PASSES = 10;
/** Wait before pass `n`, for the engine to apply the deletes: `n` steps, at most five. */
const PASS_WAIT_MS = 200;
/** `orphans:<pass>:<offset>:<changed>:<total>`. */
const CURSOR = /^orphans:(\d{1,3}):(\d{1,12}):([01]):(\d{1,12})$/;

/** `complete`: no document without a live item is left. `partial`: that could not be established. */
export type OrphanScan = 'complete' | 'partial';

export interface OrphanSweep {
  removed: number;
  /** Pass it back for the next page; `null` when the scan ended. */
  nextCursor: string | null;
  /** Set when the scan ended. */
  orphanScan?: OrphanScan;
}

interface Position {
  pass: number;
  offset: number;
  /** Something was removed, or the index shrank, during this pass. */
  changed: boolean;
  /** Documents in the index at the previous page. */
  total: number;
}

export const ORPHAN_SCAN_START = 'orphans:0:0:0:0';
export const isOrphanCursor = (cursor: string | null | undefined): cursor is string => !!cursor && CURSOR.test(cursor);

function parse(cursor: string): Position {
  const match = CURSOR.exec(cursor);
  if (!match) throw new Error('Not a cursor of the document scan.');
  return { pass: Number(match[1]), offset: Number(match[2]), changed: match[3] === '1', total: Number(match[4]) };
}

/** The engine has no such index: nothing of the collection was ever indexed. */
export function isMissingIndex(err: unknown): boolean {
  const e = err as { message?: unknown; code?: unknown; cause?: { code?: unknown } } | null;
  return /index_not_found/i.test(`${String(e?.message ?? '')} ${String(e?.code ?? '')} ${String(e?.cause?.code ?? '')}`);
}

/** Which of `ids` are live items of the collection, in this site. */
export async function liveItemIds(db: Database, siteId: string, collection: string, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set();
  const rows = await db
    .select({ id: items.id })
    .from(items)
    .innerJoin(collections, eq(collections.id, items.collectionId))
    .where(
      and(
        scopeSite(items.siteId, siteId),
        scopeSite(collections.siteId, siteId),
        eq(collections.name, collection),
        inArray(items.id, [...ids]),
        isNull(items.deletedAt),
      ),
    );
  return new Set(rows.map((row) => row.id));
}

/**
 * Check one page. Throws when the engine or the database fails: call again with
 * the same cursor.
 */
export async function sweepOrphanedDocuments(
  deps: { search: SearchProvider & Required<Pick<SearchProvider, 'documentIds'>>; db: Database; siteId: string },
  collection: string,
  cursor: string,
  limit: number,
): Promise<OrphanSweep> {
  const at = parse(cursor);
  const index = searchIndexName(deps.siteId, collection);
  if (at.pass > 0 && at.offset === 0) await new Promise((resolve) => setTimeout(resolve, PASS_WAIT_MS * Math.min(at.pass, 5)));

  let page: { ids: string[]; total: number };
  try {
    page = await deps.search.documentIds(index, { offset: at.offset, limit });
  } catch (err) {
    if (isMissingIndex(err)) return { removed: 0, nextCursor: null, orphanScan: 'complete' };
    throw err;
  }
  const live = await liveItemIds(deps.db, deps.siteId, collection, page.ids);
  const orphans = page.ids.filter((id) => !live.has(id));
  if (orphans.length > 0) await deps.search.delete(index, orphans);

  const removed = orphans.length;
  const changed = at.changed || removed > 0 || (at.offset > 0 && page.total < at.total);
  const passEnded = page.ids.length === 0 || at.offset + page.ids.length >= page.total;
  if (!passEnded) {
    const offset = at.offset + page.ids.length - removed;
    return { removed, nextCursor: `orphans:${at.pass}:${offset}:${changed ? 1 : 0}:${page.total}` };
  }
  // One read of the whole index has no positions to move.
  if (!changed || at.offset === 0) return { removed, nextCursor: null, orphanScan: 'complete' };
  if (at.pass + 1 >= MAX_ORPHAN_PASSES) return { removed, nextCursor: null, orphanScan: 'partial' };
  return { removed, nextCursor: `orphans:${at.pass + 1}:0:0:0` };
}
