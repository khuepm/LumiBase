/**
 * Content cache invalidation + ISR revalidation dispatch
 * (high-load-cache-readiness Req 8; design §3.3).
 */

import { settings, type Database } from '@lumibase/database';
import { and, eq } from 'drizzle-orm';
import type { CacheProvider, EdgeCacheProvider, QueueProvider } from '@lumibase/runtime';
import { purgeEdgeByTag } from '@lumibase/runtime';
import { dispatchRevalidation, parseTargets } from './revalidation';
import { queueAccepts } from './queue-routing';
import { queuedJobAllowed, type SiteWorkGate } from '../platform/tenant-state';
import { isEnvironmentSite } from './environments/isolation';
import { jobDbFor } from '../platform/database';

export const REVALIDATION_DISPATCH_QUEUE = 'revalidation-dispatch';

export interface RevalidationDispatchJob {
  siteId: string;
  collection: string;
}

export function itemsTag(siteId: string, collection: string): string {
  return `items:${siteId}:${collection}`;
}

export function deliverTag(siteId: string): string {
  return `deliver:${siteId}`;
}

/**
 * Purge the edge copies recorded under `tag`, then report the count (#392).
 *
 * Split out so both tag-purge entry points below reach the same two layers.
 * Never throws: an edge that cannot be purged falls back to expiring on
 * `s-maxage`, which is exactly where this was before the index existed.
 */
async function purgeEdge(
  cache: CacheProvider | null | undefined,
  edgeCache: EdgeCacheProvider | null | undefined,
  tag: string,
): Promise<void> {
  if (!edgeCache) return;
  try {
    const purged = await purgeEdgeByTag(cache, edgeCache, tag);
    if (purged > 0) {
      void import('../routes/metrics').then((m) =>
        m.cacheOperationsTotal.inc({ op: 'purgeEdge', result: 'ok', backend: 'edge' }),
      );
    }
  } catch (error) {
    console.warn('[content-invalidation] edge purge failed', { tag, error });
    void import('../routes/metrics').then((m) =>
      m.cacheOperationsTotal.inc({ op: 'purgeEdge', result: 'error', backend: 'edge' }),
    );
  }
}

/** Best-effort tag purge for item collection writes — never fails the caller. */
export async function invalidateItemsTag(
  cache: CacheProvider | null | undefined,
  siteId: string,
  collection: string,
  edgeCache?: EdgeCacheProvider | null,
): Promise<void> {
  if (!cache || !siteId) return;
  await purgeEdge(cache, edgeCache, itemsTag(siteId, collection));
  try {
    await cache.invalidateByTag(itemsTag(siteId, collection));
  } catch (error) {
    console.warn('[content-invalidation] items tag purge failed', {
      siteId,
      collection,
      error,
    });
    void import('../routes/metrics').then((m) =>
      m.cacheOperationsTotal.inc({ op: 'invalidateByTag', result: 'error', backend: 'unknown' }),
    );
  }
}

/** Best-effort deliver-site tag purge (schema apply). */
export async function invalidateDeliverTag(
  cache: CacheProvider | null | undefined,
  siteId: string,
  edgeCache?: EdgeCacheProvider | null,
): Promise<void> {
  if (!cache || !siteId) return;
  await purgeEdge(cache, edgeCache, deliverTag(siteId));
  try {
    await cache.invalidateByTag(deliverTag(siteId));
  } catch (error) {
    console.warn('[content-invalidation] deliver tag purge failed', { siteId, error });
    void import('../routes/metrics').then((m) =>
      m.cacheOperationsTotal.inc({ op: 'invalidateByTag', result: 'error', backend: 'unknown' }),
    );
  }
}

/** Load targets and dispatch ISR revalidation for one collection tag. */
export async function runRevalidationDispatch(
  db: Database,
  siteId: string,
  collection: string,
): Promise<void> {
  // Content Environments (#853): never revalidate a frontend from an environment.
  if (await isEnvironmentSite(db, siteId)) return;
  const [row] = await db
    .select()
    .from(settings)
    .where(and(eq(settings.siteId, siteId), eq(settings.key, 'revalidation.targets')));
  const targets = parseTargets(row?.value);
  if (targets.length === 0) return;

  const results = await dispatchRevalidation(targets, [collection]);
  void import('../routes/metrics').then((m) => {
    for (const result of results) {
      m.revalidationDispatchesTotal.inc({ ok: result.ok ? 'true' : 'false' });
    }
  });
}

/**
 * Enqueue ISR revalidation after an item mutation, or dispatch it inline.
 * Best-effort — never fails the write path.
 */
export async function dispatchItemRevalidation(deps: {
  db: Database;
  queue?: QueueProvider;
  siteId: string;
  collection: string;
}): Promise<void> {
  try {
    // No producer binding (Workers before B131 provisioning): dispatch inline
    // instead of enqueueing a job that throws and drops the revalidation.
    if (queueAccepts(deps.queue, REVALIDATION_DISPATCH_QUEUE)) {
      await deps.queue.enqueue<RevalidationDispatchJob>(REVALIDATION_DISPATCH_QUEUE, 'dispatch', {
        siteId: deps.siteId,
        collection: deps.collection,
      });
      return;
    }
    // Awaited, not detached (#863): on Workers nothing keeps a floating
    // promise alive once the response is sent, so a `void` dispatch could be
    // cut off. Each target POST is bounded by a 5s timeout in `revalidation`.
    try {
      await runRevalidationDispatch(deps.db, deps.siteId, deps.collection);
    } catch (error) {
      console.warn('[content-invalidation] revalidation dispatch failed', {
        siteId: deps.siteId,
        collection: deps.collection,
        error,
      });
    }
  } catch (error) {
    console.warn('[content-invalidation] revalidation enqueue failed', {
      siteId: deps.siteId,
      collection: deps.collection,
      error,
    });
  }
}

export interface RevalidationWorkerDeps {
  db: Database;
  queue?: QueueProvider;
  /** Tenant state gate (`platform/tenant-state.ts`); ungated when absent. */
  tenantGate?: SiteWorkGate;
}

/** Long-lived consumer for `revalidation-dispatch` jobs (Docker/Node). */
export function registerRevalidationWorker(deps: RevalidationWorkerDeps): void {
  deps.queue?.process<RevalidationDispatchJob>(REVALIDATION_DISPATCH_QUEUE, async (job) => {
    if (!(await queuedJobAllowed(deps.tenantGate, REVALIDATION_DISPATCH_QUEUE, job.data.siteId, 'maintain'))) return;
    try {
      await runRevalidationDispatch(await jobDbFor(deps.db, job.data.siteId), job.data.siteId, job.data.collection);
    } catch (error) {
      console.error('[revalidation-dispatch] job failed', {
        siteId: job.data.siteId,
        collection: job.data.collection,
        error,
      });
      throw error;
    }
  });
}
