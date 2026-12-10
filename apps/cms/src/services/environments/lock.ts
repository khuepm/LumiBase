/**
 * Merge lock (#853 task 7.6, design §10.1, Req 10.1).
 *
 * A promote moves the environment `ready → merging` with a conditional UPDATE
 * that also requires no sibling environment of the same origin to be merging.
 * No advisory lock, so it works through Hyperdrive and transaction pooling.
 * The lock lives on the origin's own rows (`lumibase_environments.site_id`),
 * so the request connection scoped to the origin can take and drop it.
 *
 * A crashed promote leaves `merging` behind; it is taken over once it is older
 * than {@link STALE_MERGE_MS} (the lock row's `updated_at`).
 *
 * Fencing (security hardening, finding 5): each acquisition writes a fresh
 * token to `lease_owner` (unused while an environment is not forking); taking
 * over a stale lock, on the same environment or a sibling of the same origin,
 * clears the stale holder's token. Before
 * every write a run calls {@link assertMergeLockHeld}, which both heartbeats
 * (`updated_at`, so a live run is never taken over) and fences: once another
 * run took the lock over, the old one stops at its next item with
 * `MERGE_LOCK_LOST` instead of writing alongside it. Release is conditional on
 * the token, so a taken-over run never releases its successor's lock.
 */

import { and, eq, sql } from 'drizzle-orm';
import { environments, type Database } from '@lumibase/database';
import { nanoid } from 'nanoid';
import { EnvironmentError } from './errors';
import type { EnvironmentRow } from './environment-service';
import type { CacheProvider } from '@lumibase/runtime';

export const STALE_MERGE_MS = 15 * 60_000;

export interface MergeLock {
  token: string;
  /** Stops the background heartbeat; {@link releaseMergeLock} calls it. */
  stopHeartbeat?: () => void;
}

export async function acquireMergeLock(db: Database, env: EnvironmentRow): Promise<MergeLock> {
  // ISO string: a Date bound inside a raw `sql` template is not serialized by the driver.
  const staleBefore = new Date(Date.now() - STALE_MERGE_MS).toISOString();
  const token = `merge:${nanoid()}`;
  // The lock belongs to the ORIGIN, not to one environment: one transaction
  // that (1) locks every environment row of the origin, so two acquisitions
  // never decide on the same snapshot, (2) takes over any stale sibling by
  // clearing its token, so a stalled run on another environment is fenced
  // out too, and (3) acquires.
  const row = await db.transaction(async (tx) => {
    await tx.execute(sql`select id from lumibase_environments where site_id = ${env.siteId} order by id for no key update`);
    await tx
      .update(environments)
      .set({ status: 'ready', leaseOwner: null, updatedAt: new Date() })
      .where(
        and(
          eq(environments.siteId, env.siteId),
          sql`${environments.id} <> ${env.id}`,
          eq(environments.status, 'merging'),
          sql`${environments.updatedAt} < ${staleBefore}::timestamp`,
        ),
      );
    const [acquired] = await tx
      .update(environments)
      .set({ status: 'merging', leaseOwner: token, leaseUntil: null, updatedAt: new Date() })
      .where(
        and(
          eq(environments.siteId, env.siteId),
          eq(environments.id, env.id),
          sql`(${environments.status} = 'ready' or (${environments.status} = 'merging' and ${environments.updatedAt} < ${staleBefore}::timestamp))`,
          sql`not exists (
            select 1 from ${environments} sib
            where sib.site_id = ${env.siteId} and sib.id <> ${env.id} and sib.status = 'merging'
          )`,
        ),
      )
      .returning({ id: environments.id });
    return acquired;
  });
  if (!row) {
    throw new EnvironmentError('ENVIRONMENT_BUSY', 'Another promote is running on this site; try again when it finishes.', 409);
  }
  const lock: MergeLock = { token };
  lock.stopHeartbeat = startMergeHeartbeat(db, env, lock);
  return lock;
}

/** Interval of the background heartbeat; well under {@link STALE_MERGE_MS}. */
export const MERGE_HEARTBEAT_MS = 60_000;
/**
 * The background heartbeat stops after this long. A run that still makes
 * progress keeps the lock through its per-write fence; one that hangs while
 * its process stays alive loses it {@link STALE_MERGE_MS} later instead of
 * holding the origin forever.
 */
export const MERGE_HEARTBEAT_MAX_MS = 60 * 60_000;

/**
 * Keep the lock fresh while a run does work that writes nothing (planning,
 * decrypting both sides), so a long but live run is never taken as stale.
 * Returns a stop function. A heartbeat that finds the lock lost does nothing
 * else: the run's next {@link assertMergeLockHeld} stops it.
 */
export function startMergeHeartbeat(
  db: Database,
  env: Pick<EnvironmentRow, 'id' | 'siteId'>,
  lock: MergeLock,
  everyMs = MERGE_HEARTBEAT_MS,
  maxMs = MERGE_HEARTBEAT_MAX_MS,
): () => void {
  const startedAt = Date.now();
  const timer = setInterval(() => {
    if (Date.now() - startedAt >= maxMs) {
      clearInterval(timer);
      return;
    }
    void assertMergeLockHeld(db, env, lock).catch(() => clearInterval(timer));
  }, everyMs);
  (timer as { unref?: () => void }).unref?.();
  return () => clearInterval(timer);
}

/** Heartbeat + fence: throws `MERGE_LOCK_LOST` once this run no longer holds the lock. */
export async function assertMergeLockHeld(db: Database, env: Pick<EnvironmentRow, 'id' | 'siteId'>, lock: MergeLock): Promise<void> {
  const [row] = await db
    .update(environments)
    .set({ updatedAt: new Date() })
    .where(
      and(
        eq(environments.siteId, env.siteId),
        eq(environments.id, env.id),
        eq(environments.status, 'merging'),
        eq(environments.leaseOwner, lock.token),
      ),
    )
    .returning({ id: environments.id });
  if (!row) {
    throw new EnvironmentError('MERGE_LOCK_LOST', 'Another promote took over this environment; this run stopped before its next write.', 409);
  }
}

export async function releaseMergeLock(db: Database, env: EnvironmentRow, extra: Partial<EnvironmentRow> = {}, lock?: MergeLock): Promise<void> {
  lock?.stopHeartbeat?.();
  await db
    .update(environments)
    .set({ status: 'ready', leaseOwner: null, leaseUntil: null, updatedAt: new Date(), ...extra })
    .where(
      and(
        eq(environments.siteId, env.siteId),
        eq(environments.id, env.id),
        eq(environments.status, 'merging'),
        ...(lock ? [eq(environments.leaseOwner, lock.token)] : []),
      ),
    );
}

// ── Dry-run bound ───────────────────────────────────────────────────────────

/** Counter key; the site id is the 2nd segment (Cloudflare counters shard by it). */
export function dryRunSlotKey(siteId: string): string {
  return `envdry:${siteId}`;
}

/** Safety expiry of the in-flight counter, should a process die mid dry run. */
export const DRY_RUN_SLOT_TTL_SECONDS = 300;

/**
 * Run a promote / merge dry run inside a per-site concurrency bound (finding
 * 5). A dry run takes no merge lock (it writes nothing), but it plans both
 * sites and decrypts up to 2 001 items on each, so an unbounded number of them
 * in parallel is the expensive part. Shared counter through the runtime cache
 * (`increment`), never a binding. Fails open when the cache cannot count: the
 * caller is a site admin and the per-request work is bounded anyway.
 */
export async function withDryRunSlot<T>(
  cache: CacheProvider | undefined,
  siteId: string,
  max: number,
  fn: () => Promise<T>,
): Promise<T> {
  if (!cache) return fn();
  const key = dryRunSlotKey(siteId);
  let inFlight: number;
  try {
    inFlight = await cache.increment(key, 1, { ttl: DRY_RUN_SLOT_TTL_SECONDS });
  } catch {
    return fn();
  }
  // If the counter expired while this run was in flight, leaving would drive
  // it negative and admit extra runs: put it back to zero instead.
  const leave = async () => {
    try {
      const after = await cache.increment(key, -1, { ttl: DRY_RUN_SLOT_TTL_SECONDS });
      if (after < 0) await cache.increment(key, -after, { ttl: DRY_RUN_SLOT_TTL_SECONDS });
    } catch {
      // Best effort: the TTL resets a counter that could not be decremented.
    }
  };
  if (inFlight > max) {
    await leave();
    throw new EnvironmentError('ENVIRONMENT_DRY_RUN_BUSY', `At most ${max} dry run(s) may run at once on this site; try again shortly.`, 429, { maxConcurrentDryRuns: max, retryAfterSeconds: 5 });
  }
  try {
    return await fn();
  } finally {
    await leave();
  }
}
