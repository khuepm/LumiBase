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
 * token to `lease_owner` (unused while an environment is not forking). Before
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
}

export async function acquireMergeLock(db: Database, env: EnvironmentRow): Promise<MergeLock> {
  // ISO string: a Date bound inside a raw `sql` template is not serialized by the driver.
  const staleBefore = new Date(Date.now() - STALE_MERGE_MS).toISOString();
  const token = `merge:${nanoid()}`;
  const [row] = await db
    .update(environments)
    .set({ status: 'merging', leaseOwner: token, leaseUntil: null, updatedAt: new Date() })
    .where(
      and(
        eq(environments.siteId, env.siteId),
        eq(environments.id, env.id),
        sql`(${environments.status} = 'ready' or (${environments.status} = 'merging' and ${environments.updatedAt} < ${staleBefore}::timestamp))`,
        sql`not exists (
          select 1 from ${environments} sib
          where sib.site_id = ${env.siteId} and sib.id <> ${env.id}
            and sib.status = 'merging' and sib.updated_at >= ${staleBefore}::timestamp
        )`,
      ),
    )
    .returning({ id: environments.id });
  if (!row) {
    throw new EnvironmentError('ENVIRONMENT_BUSY', 'Another promote is running on this site; try again when it finishes.', 409);
  }
  return { token };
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
  const key = `environments:dry-run:${siteId}`;
  let inFlight: number;
  try {
    inFlight = await cache.increment(key, 1, { ttl: DRY_RUN_SLOT_TTL_SECONDS });
  } catch {
    return fn();
  }
  const leave = () => cache.increment(key, -1, { ttl: DRY_RUN_SLOT_TTL_SECONDS }).catch(() => undefined);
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
