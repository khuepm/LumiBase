/**
 * Change Feed reader — keyset pagination over the outbox (Req 2.1–2.5).
 *
 * Paging semantics live HERE, against a small `CdcEventStore` port, so the
 * gap-free/filter properties (P2, P8) are testable on the in-memory store
 * (repo `InMemory*` convention) while production reads go through Drizzle
 * with an equivalent SQL keyset predicate.
 *
 * Two ordering rules from the design apply to every read path:
 * - order/compare by the composite keyset `(occurred_at, id)` (§3.1);
 * - a **safety lag** (default 2s, §6): never read past `now - lag`, so a
 *   event being committed cannot be overtaken and then skipped. For
 *   transactions longer than the lag the store also stops before the oldest
 *   event of the SAME site that is not committed yet, for at most
 *   {@link WATERMARK_MAX_HOLD_S} ({@link CdcEventStore.listAfter}).
 */

import { and, asc, count, desc, eq, gt, inArray, lt, ne, or, sql, type SQL } from 'drizzle-orm';
import { cdcChangeEvents, cdcPruned, type Database } from '@lumibase/database';
import {
  encodeCdcCursor,
  type CdcCursor,
  type CdcOperation,
} from '@lumibase/contracts/schemas';
import { compareKeyset } from './subscription-state';

export const SAFETY_LAG_MS = 2_000;

/**
 * Lock names of the writer, which must match migration 0095: class =
 * `hashtext(WRITER_LOCK_PREFIX || site_id)`, key = seconds since 2026-01-01
 * UTC. The class of migration 0094 had no site in it; it is still read, so a
 * database that has not run 0095 yet keeps its protection during an upgrade.
 */
const WRITER_LOCK_PREFIX = 'lumibase.cdc.feed:';
const LEGACY_WRITER_LOCK_CLASS = 1_667_522_659;
const WRITER_LOCK_EPOCH_S = 1_767_225_600;

/**
 * Longest an open transaction holds the readers of its site back. A lock older
 * than this is ignored, so a connection left idle in a transaction delays its
 * own site's feed by a minute, not forever. No event is lost to that: a
 * transaction whose first event is older than 30 seconds when it commits has
 * its events re-stamped with the commit-time clock (migration 0095), which
 * puts them after every cursor. What is given up: those events carry the time
 * of the commit instead of the time of the write, and a commit that itself
 * takes longer than the 30 seconds between the two limits is not covered.
 */
export const WATERMARK_MAX_HOLD_S = 60;

/**
 * How long one process reuses a site's watermark. The lookup scans `pg_locks`,
 * and long-polls, streams and dispatcher lanes of one site would otherwise each
 * run it every second. A reused value is as safe as a fresh one: it only says
 * "complete before T", which stays true; it is merely up to this much older.
 */
export const WATERMARK_CACHE_MS = 1_000;
const WATERMARK_CACHE_MAX_SITES = 2_000;

interface WatermarkEntry {
  fetchedAtMs: number;
  completeBefore: Promise<Date>;
}

/** Per process, by site: a site lives in one database. */
const watermarkCache = new Map<string, WatermarkEntry>();

/** Tests only: forget every cached watermark. */
export function resetWatermarkCache(): void {
  watermarkCache.clear();
}

export interface StoredChangeEvent {
  id: string;
  siteId: string;
  /** Resource kind — defaults to 'item' for rows written before this column. */
  resource?: string;
  collection: string;
  itemId: string;
  operation: CdcOperation;
  payload: Record<string, unknown> | null;
  changedFields: string[] | null;
  schemaVersion: number;
  actorType: string;
  actorId: string | null;
  source: string;
  occurredAt: Date;
}

export interface FeedFilters {
  collections?: string[];
  operations?: CdcOperation[];
}

/** Read port over the outbox — Drizzle in production, in-memory in tests. */
export interface CdcEventStore {
  /**
   * Events strictly after `after` (exclusive keyset), matching the filters,
   * with `occurredAt < notAfter`, ordered by `(occurredAt, id)` asc, at most
   * `limit` rows. Never returns an event later than one still uncommitted.
   */
  listAfter(
    siteId: string,
    after: CdcCursor | null,
    filters: FeedFilters,
    limit: number,
    notAfter: Date,
  ): Promise<StoredChangeEvent[]>;
  /** Earliest event still retained for the site (any filter), or null. */
  earliest(siteId: string): Promise<StoredChangeEvent | null>;
  /** Latest event for the site, or null — the feed head (lag denominator). */
  latest(siteId: string): Promise<StoredChangeEvent | null>;
  /** Newest event retention has deleted for the site, or null. */
  lastPruned(siteId: string): Promise<CdcCursor | null>;
  /** Number of events strictly after `after` (null = everything). Drives Req 3.5 lag. */
  countAfter(siteId: string, after: CdcCursor | null): Promise<number>;
}

export function eventKeyset(event: Pick<StoredChangeEvent, 'id' | 'occurredAt'>): CdcCursor {
  return { occurredAtMs: event.occurredAt.getTime(), eventId: event.id };
}

export class InMemoryCdcEventStore implements CdcEventStore {
  constructor(
    private readonly events: StoredChangeEvent[] = [],
    private readonly pruned: Record<string, CdcCursor> = {},
  ) {}

  async lastPruned(siteId: string): Promise<CdcCursor | null> {
    return this.pruned[siteId] ?? null;
  }

  add(event: StoredChangeEvent): void {
    this.events.push(event);
  }

  async listAfter(
    siteId: string,
    after: CdcCursor | null,
    filters: FeedFilters,
    limit: number,
    notAfter: Date,
  ): Promise<StoredChangeEvent[]> {
    return this.events
      .filter((e) => e.siteId === siteId)
      .filter((e) => e.occurredAt.getTime() < notAfter.getTime())
      .filter((e) => (after ? compareKeyset(eventKeyset(e), after) > 0 : true))
      .filter((e) =>
        filters.collections?.length ? filters.collections.includes(e.collection) : e.resource !== 'auth',
      )
      .filter((e) =>
        filters.operations?.length ? filters.operations.includes(e.operation) : true,
      )
      .sort((a, b) => compareKeyset(eventKeyset(a), eventKeyset(b)))
      .slice(0, limit);
  }

  async earliest(siteId: string): Promise<StoredChangeEvent | null> {
    const site = this.events
      .filter((e) => e.siteId === siteId)
      .sort((a, b) => compareKeyset(eventKeyset(a), eventKeyset(b)));
    return site[0] ?? null;
  }

  async latest(siteId: string): Promise<StoredChangeEvent | null> {
    const site = this.events
      .filter((e) => e.siteId === siteId)
      .sort((a, b) => compareKeyset(eventKeyset(a), eventKeyset(b)));
    return site[site.length - 1] ?? null;
  }

  async countAfter(siteId: string, after: CdcCursor | null): Promise<number> {
    return this.events
      .filter((e) => e.siteId === siteId)
      .filter((e) => (after ? compareKeyset(eventKeyset(e), after) > 0 : true)).length;
  }
}

export class DrizzleCdcEventStore implements CdcEventStore {
  constructor(
    private readonly db: Database,
    /** 0 looks the watermark up on every read. */
    private readonly watermarkCacheMs = WATERMARK_CACHE_MS,
  ) {}

  /**
   * Instant before which the site's feed is complete: the start of the second
   * in which its oldest uncommitted event was written, or the database clock
   * of the lookup when there is none. Every event stamped after the lookup
   * carries a later `occurred_at`. Has to be looked up BEFORE the page is
   * read: a transaction gives its lock up only once its rows are visible.
   */
  private async lookUpCompleteBefore(siteId: string): Promise<Date> {
    const rows = (await this.db.execute(sql`
      SELECT (floor(extract(epoch FROM statement_timestamp()) * 1000))::float8 AS read_at_ms,
             min(objid::bigint)::int AS second
      FROM pg_locks
      WHERE locktype = 'advisory' AND objsubid = 2
        AND classid IN (
          ${LEGACY_WRITER_LOCK_CLASS}::oid,
          hashtext(${WRITER_LOCK_PREFIX + siteId}::text)::oid
        )
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
        AND objid::bigint >= floor(extract(epoch FROM statement_timestamp()))::bigint
          - ${WRITER_LOCK_EPOCH_S}::bigint - ${WATERMARK_MAX_HOLD_S}::bigint
    `)) as unknown as Array<{ read_at_ms: number | string; second: number | null }>;
    const readAtMs = Number(rows[0]?.read_at_ms);
    const second = rows[0]?.second;
    if (!Number.isFinite(readAtMs)) throw new Error('Change feed watermark lookup returned no clock');
    return new Date(second == null ? readAtMs : Math.min(readAtMs, (WRITER_LOCK_EPOCH_S + second) * 1_000));
  }

  private completeBefore(siteId: string): Promise<Date> {
    const nowMs = Date.now();
    const cached = watermarkCache.get(siteId);
    if (cached && nowMs - cached.fetchedAtMs < this.watermarkCacheMs) return cached.completeBefore;
    if (watermarkCache.size >= WATERMARK_CACHE_MAX_SITES) {
      for (const [key, entry] of watermarkCache) {
        if (nowMs - entry.fetchedAtMs >= WATERMARK_CACHE_MS) watermarkCache.delete(key);
      }
      if (watermarkCache.size >= WATERMARK_CACHE_MAX_SITES) watermarkCache.clear();
    }
    const entry: WatermarkEntry = { fetchedAtMs: nowMs, completeBefore: this.lookUpCompleteBefore(siteId) };
    watermarkCache.set(siteId, entry);
    // A failed lookup is not reused; each caller of this round still sees it.
    entry.completeBefore.catch(() => {
      if (watermarkCache.get(siteId) === entry) watermarkCache.delete(siteId);
    });
    return entry.completeBefore;
  }

  async lastPruned(siteId: string): Promise<CdcCursor | null> {
    const [row] = await this.db
      .select()
      .from(cdcPruned)
      .where(eq(cdcPruned.siteId, siteId))
      .limit(1);
    return row ? { occurredAtMs: row.occurredAt.getTime(), eventId: row.eventId } : null;
  }

  async listAfter(
    siteId: string,
    after: CdcCursor | null,
    filters: FeedFilters,
    limit: number,
    notAfter: Date,
  ): Promise<StoredChangeEvent[]> {
    const completeBefore = await this.completeBefore(siteId);
    const conditions: (SQL | undefined)[] = [
      eq(cdcChangeEvents.siteId, siteId),
      lt(cdcChangeEvents.occurredAt, completeBefore < notAfter ? completeBefore : notAfter),
    ];
    if (after) {
      const afterDate = new Date(after.occurredAtMs);
      conditions.push(
        or(
          gt(cdcChangeEvents.occurredAt, afterDate),
          and(
            eq(cdcChangeEvents.occurredAt, afterDate),
            gt(cdcChangeEvents.id, after.eventId),
          ),
        ),
      );
    }
    if (filters.collections?.length) {
      conditions.push(inArray(cdcChangeEvents.collection, filters.collections));
    } else {
      // "All collections" means content and schema. Auth events say who signed
      // in and when, so a consumer receives them only by naming them.
      conditions.push(ne(cdcChangeEvents.resource, 'auth'));
    }
    if (filters.operations?.length) {
      conditions.push(inArray(cdcChangeEvents.operation, filters.operations));
    }
    const rows = await this.db
      .select()
      .from(cdcChangeEvents)
      .where(and(...conditions))
      .orderBy(asc(cdcChangeEvents.occurredAt), asc(cdcChangeEvents.id))
      .limit(limit);
    return rows as unknown as StoredChangeEvent[];
  }

  async earliest(siteId: string): Promise<StoredChangeEvent | null> {
    const [row] = await this.db
      .select()
      .from(cdcChangeEvents)
      .where(eq(cdcChangeEvents.siteId, siteId))
      .orderBy(asc(cdcChangeEvents.occurredAt), asc(cdcChangeEvents.id))
      .limit(1);
    return (row as unknown as StoredChangeEvent) ?? null;
  }

  async latest(siteId: string): Promise<StoredChangeEvent | null> {
    const [row] = await this.db
      .select()
      .from(cdcChangeEvents)
      .where(eq(cdcChangeEvents.siteId, siteId))
      .orderBy(desc(cdcChangeEvents.occurredAt), desc(cdcChangeEvents.id))
      .limit(1);
    return (row as unknown as StoredChangeEvent) ?? null;
  }

  async countAfter(siteId: string, after: CdcCursor | null): Promise<number> {
    const conditions: (SQL | undefined)[] = [eq(cdcChangeEvents.siteId, siteId)];
    if (after) {
      const afterDate = new Date(after.occurredAtMs);
      conditions.push(
        or(
          gt(cdcChangeEvents.occurredAt, afterDate),
          and(
            eq(cdcChangeEvents.occurredAt, afterDate),
            gt(cdcChangeEvents.id, after.eventId),
          ),
        ),
      );
    }
    const [row] = await this.db
      .select({ n: count() })
      .from(cdcChangeEvents)
      .where(and(...conditions));
    return Number(row?.n ?? 0);
  }
}

/** Thrown when the caller's cursor predates the retention floor (Req 2.5 → 410). */
export class CursorExpiredError extends Error {
  constructor(public readonly earliestCursor: string | null) {
    super('Cursor predates the retention floor');
    this.name = 'CursorExpiredError';
  }
}

export interface FeedPage {
  events: StoredChangeEvent[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface FeedReaderDeps {
  store: CdcEventStore;
  siteId: string;
  /** Retention window used for the 410 floor check (Req 2.5). */
  retentionDays: number;
  now?: () => Date;
  safetyLagMs?: number;
}

export class FeedReader {
  constructor(private readonly deps: FeedReaderDeps) {}

  async read(
    cursor: CdcCursor | null,
    filters: FeedFilters,
    limit: number,
  ): Promise<FeedPage> {
    const now = (this.deps.now ?? (() => new Date()))();
    const floorMs = now.getTime() - this.deps.retentionDays * 86_400_000;
    if (cursor && cursor.occurredAtMs < floorMs) {
      // An old cursor on a quiet site has missed nothing. Only an event deleted
      // after the cursor makes it unusable.
      const pruned = await this.deps.store.lastPruned(this.deps.siteId);
      if (pruned && compareKeyset(pruned, cursor) > 0) {
        const earliest = await this.deps.store.earliest(this.deps.siteId);
        throw new CursorExpiredError(
          earliest ? encodeCdcCursor(eventKeyset(earliest)) : null,
        );
      }
    }

    const notAfter = new Date(now.getTime() - (this.deps.safetyLagMs ?? SAFETY_LAG_MS));
    // Over-fetch by one to compute hasMore without a second query.
    const rows = await this.deps.store.listAfter(
      this.deps.siteId,
      cursor,
      filters,
      limit + 1,
      notAfter,
    );
    const events = rows.slice(0, limit);
    const last = events[events.length - 1];
    return {
      events,
      nextCursor: last ? encodeCdcCursor(eventKeyset(last)) : null,
      hasMore: rows.length > limit,
    };
  }
}
