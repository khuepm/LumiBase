import { and, eq, isNull } from 'drizzle-orm';
import { items, scopeSite, type Database } from '@lumibase/database';

/**
 * Version-checked re-encryption writes for the background crypto workers
 * (`rewrap-worker`, `envelope-migration-worker`).
 *
 * Both workers read an item's `data` / `dek_wrapped`, re-encrypt in memory,
 * then write the result back. An unconditional write would silently drop any
 * `PATCH` that landed between the read and the write. Every write therefore
 * carries `AND version = <version read>`: a concurrent content write bumps
 * `version` (`nextItemVersion()`), the worker's UPDATE matches 0 rows, and the
 * worker re-reads the row and tries again.
 *
 * The workers do **not** bump `version` themselves. Re-encryption leaves the
 * item's logical content unchanged (design §14.7 of content-environments), and
 * bumping would make an editor's `If-Match` fail for no visible reason. This
 * is still safe for the other direction: a `PATCH` that read the row before
 * the worker wrote re-encrypts the whole record from plaintext with the
 * current key and envelope mode, writing `data` and `dek_wrapped` together, so
 * it never pairs stale ciphertext with a new DEK.
 */

/** Attempts per row (first try + re-reads) before the worker yields. */
export const REWRITE_MAX_ATTEMPTS = 3;

export interface RewriteRow {
  id: string;
  data: unknown;
  collectionId: string;
  dekWrapped: string | null;
  version: number;
}

/** The columns a rewrite worker selects. */
export const rewriteRowColumns = {
  id: items.id,
  data: items.data,
  collectionId: items.collectionId,
  dekWrapped: items.dekWrapped,
  version: items.version,
} as const;

/** `written`: row updated · `skipped`: nothing to do · `conflict`: lost the race. */
export type RewriteOutcome = 'written' | 'skipped' | 'conflict';

/**
 * UPDATE the row only if its `version` is still the one read. Returns
 * `written`, or `conflict` when a concurrent write (or delete) got there first.
 */
export async function writeIfUnchanged(
  db: Database,
  siteId: string,
  row: Pick<RewriteRow, 'id' | 'version'>,
  set: { data?: Record<string, unknown>; dekWrapped?: string | null },
): Promise<RewriteOutcome> {
  const updated = await db
    .update(items)
    .set(set)
    .where(
      and(
        scopeSite(items.siteId, siteId),
        eq(items.id, row.id),
        eq(items.version, row.version),
        isNull(items.deletedAt),
      ),
    )
    .returning({ id: items.id });
  return updated.length > 0 ? 'written' : 'conflict';
}

/**
 * Run `process` for one row, re-reading and retrying on a version conflict up
 * to {@link REWRITE_MAX_ATTEMPTS} times. A row deleted meanwhile is `skipped`.
 * `conflict` means the row is still being written concurrently; the caller
 * stops its batch before it so the row is picked up on the next run.
 */
export async function rewriteWithRetry(
  db: Database,
  siteId: string,
  first: RewriteRow,
  process: (row: RewriteRow) => Promise<RewriteOutcome>,
): Promise<RewriteOutcome> {
  let row: RewriteRow | undefined = first;
  for (let attempt = 1; ; attempt++) {
    const outcome = await process(row);
    if (outcome !== 'conflict' || attempt >= REWRITE_MAX_ATTEMPTS) return outcome;
    [row] = await db
      .select(rewriteRowColumns)
      .from(items)
      .where(and(scopeSite(items.siteId, siteId), eq(items.id, first.id), isNull(items.deletedAt)))
      .limit(1);
    if (!row) return 'skipped';
  }
}
