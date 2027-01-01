import { and, asc, eq, gt, isNotNull, isNull, lte, ne, notInArray, or } from 'drizzle-orm';
import { collections, items, settings, scopeSite, type Database } from '@lumibase/database';
import type { QueueProvider, SearchProvider } from '@lumibase/runtime';
import { batchForOpenSites, type SiteWorkGate } from '../platform/tenant-state';
import { nextItemVersion } from './item-etag';
import { dispatchRevalidation, parseTargets } from './revalidation';
import { AuditLogger } from '../modules/audit/logger';
import { itemServiceForSystem } from './item-service-factory';
import { auditSearchRemoval, newSearchRemovalReport } from './search-removal';
import { sweepDueReleases } from './release-service';
import { runDueScheduledFlows } from './flow-scheduler';
import { editorialGateClause, publishStampsSql, unpublishTarget } from './publication-state';
import { forEachSiteDatabase } from '../platform/database';
import { siteScopeWhere, type SiteScope } from '../platform/site-scope';

/**
 * Content scheduler (regulated-content-readiness task 7; Req 7.3, 7.4, 7.6, 7.7).
 *
 * Mirrors the veto-commit worker model (design §8): the primary path is a
 * periodic tick on the existing QueueProvider / Flows schedule trigger, with a
 * safety-net sweep for items the queue missed (catch-up after downtime).
 *
 * Idempotency (Req 7.6): each transition is a conditional UPDATE guarded by the
 * source state (`status != target`). Only rows actually flipped trigger
 * revalidation, so re-running over the same timestamp is a no-op and never
 * double-fires side-effects.
 */

export const SCHEDULER_QUEUE = 'content-scheduler';

export interface SchedulerDeps {
  db: Database;
  queue?: QueueProvider;
  /** Search engine, when one is configured: retention removes documents from it. */
  search?: SearchProvider;
  /** Tenant state gate (`platform/tenant-state.ts`); ungated when absent. */
  tenantGate?: SiteWorkGate;
  /**
   * Sites this pass may touch (#1110). `undefined` = every site, exactly as
   * before; set per database by `forEachSiteDatabase`.
   */
  scope?: SiteScope;
}

export interface SchedulerTickResult {
  published: number;
  unpublished: number;
  /** Scheduled Content Releases published this tick. */
  releasesPublished: number;
  /** Due scheduled flows enqueued this tick (visual-flow-builder Req 2). */
  flowsEnqueued: number;
}

/** Best-effort revalidation of collection tags for a site (Req 7.3, 7.4). */
async function revalidate(db: Database, siteId: string, tags: string[]): Promise<void> {
  if (tags.length === 0) return;
  try {
    const [row] = await db
      .select()
      .from(settings)
      .where(and(eq(settings.siteId, siteId), eq(settings.key, 'revalidation.targets')));
    const targets = parseTargets(row?.value);
    if (targets.length > 0) await dispatchRevalidation(targets, tags);
  } catch {
    // Revalidation is best-effort; the state transition has already committed.
  }
}

/** Map collectionId → name for revalidation tags. */
async function collectionNames(db: Database, siteId: string, ids: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (ids.length === 0) return map;
  const rows = await db
    .select({ id: collections.id, name: collections.name })
    .from(collections)
    .where(scopeSite(collections.siteId, siteId));
  for (const r of rows) if (ids.includes(r.id)) map.set(r.id, r.name);
  return map;
}

/**
 * Tell the Change Feed which items this sweep moved: it writes the rows
 * directly, so nothing else would. Grouped by site and collection.
 */
async function announceStatusChanges(
  deps: SchedulerDeps,
  moved: ReadonlyArray<{ id: string; siteId: string; collectionId: string }>,
): Promise<void> {
  const bySite = new Map<string, Map<string, string[]>>();
  for (const row of moved) {
    const site = bySite.get(row.siteId) ?? new Map<string, string[]>();
    site.set(row.collectionId, [...(site.get(row.collectionId) ?? []), row.id]);
    bySite.set(row.siteId, site);
  }
  for (const [siteId, byCollection] of bySite) {
    const names = await collectionNames(deps.db, siteId, [...byCollection.keys()]);
    const svc = itemServiceForSystem({ db: deps.db, siteId, queue: deps.queue }, 'scheduler');
    for (const [collectionId, ids] of byCollection) {
      const name = names.get(collectionId);
      if (name) await svc.announceDirectUpdate(name, ids, ['status']);
    }
  }
}

/**
 * Publish items whose `publishAt` is due (Req 7.3). Flips not-yet-published
 * items in their Publish_Window to `published` and revalidates per collection.
 * An unapproved item of an editorial-workflow collection stays as it is; reading
 * it gives the reason (`publishBlockedReason`).
 */
export async function sweepDuePublish(deps: SchedulerDeps, now = new Date()): Promise<number> {
  const due = await batchForOpenSites(deps.tenantGate, 'write', (excluded) => deps.db
    .select({ id: items.id, siteId: items.siteId, collectionId: items.collectionId })
    .from(items)
    .where(
      and(
        ne(items.status, 'published'),
        isNull(items.deletedAt),
        isNotNull(items.publishAt),
        lte(items.publishAt, now),
        // Respect any unpublish bound that has not yet elapsed.
        or(isNull(items.unpublishAt), gt(items.unpublishAt, now)),
        editorialGateClause(),
        siteScopeWhere(items.siteId, deps.scope),
        excluded.length > 0 ? notInArray(items.siteId, [...excluded]) : undefined,
      ),
    )
    .orderBy(asc(items.publishAt))
    .limit(200));

  if (due.length === 0) return 0;

  const ids = due.map((d) => d.id);
  const moved: typeof due = [];
  // Conditional flip — only rows still not published are affected (idempotent).
  for (const row of due) {
    const flipped = await deps.db
      .update(items)
      .set({ status: 'published', editorialState: 'published', updatedAt: new Date(), version: nextItemVersion(), ...publishStampsSql() })
      // Item ids are unique per site only: match the site too.
      .where(and(eq(items.siteId, row.siteId), eq(items.id, row.id), ne(items.status, 'published'), editorialGateClause()))
      .returning({ id: items.id });
    if (flipped.length > 0) moved.push(row);
  }
  await announceStatusChanges(deps, moved);

  // Revalidate affected collections once.
  const bySite = new Map<string, Set<string>>();
  for (const row of due) {
    if (!bySite.has(row.siteId)) bySite.set(row.siteId, new Set());
    bySite.get(row.siteId)!.add(row.collectionId);
  }
  for (const [siteId, collIds] of bySite) {
    const names = await collectionNames(deps.db, siteId, [...collIds]);
    await revalidate(deps.db, siteId, [...names.values()]);
  }
  return ids.length;
}

/**
 * Unpublish items whose `unpublishAt` has elapsed (Req 7.4). Moves published
 * items to the collection's unpublish target (archived|draft).
 */
export async function sweepDueUnpublish(deps: SchedulerDeps, now = new Date()): Promise<number> {
  const due = await batchForOpenSites(deps.tenantGate, 'write', (excluded) => deps.db
    .select({ id: items.id, siteId: items.siteId, collectionId: items.collectionId })
    .from(items)
    .where(
      and(
        eq(items.status, 'published'),
        isNull(items.deletedAt),
        isNotNull(items.unpublishAt),
        lte(items.unpublishAt, now),
        siteScopeWhere(items.siteId, deps.scope),
        excluded.length > 0 ? notInArray(items.siteId, [...excluded]) : undefined,
      ),
    )
    .orderBy(asc(items.unpublishAt))
    .limit(200));

  if (due.length === 0) return 0;

  const collIdsBySite = new Map<string, Set<string>>();
  const moved: typeof due = [];
  for (const row of due) {
    // Resolve target per collection meta.
    const [coll] = await deps.db
      .select({ meta: collections.meta })
      .from(collections)
      .where(eq(collections.id, row.collectionId))
      .limit(1);
    const target = unpublishTarget(coll?.meta);
    const flipped = await deps.db
      .update(items)
      .set({
        status: target,
        editorialState: target === 'draft' ? 'draft' : null,
        updatedAt: new Date(),
        version: nextItemVersion(),
      })
      .where(and(eq(items.siteId, row.siteId), eq(items.id, row.id), eq(items.status, 'published')))
      .returning({ id: items.id });
    if (flipped.length > 0) moved.push(row);
    if (!collIdsBySite.has(row.siteId)) collIdsBySite.set(row.siteId, new Set());
    collIdsBySite.get(row.siteId)!.add(row.collectionId);
  }

  await announceStatusChanges(deps, moved);

  for (const [siteId, collIds] of collIdsBySite) {
    const names = await collectionNames(deps.db, siteId, [...collIds]);
    await revalidate(deps.db, siteId, [...names.values()]);
  }
  return due.length;
}

/** One scheduler tick: apply due publishes then due unpublishes (Req 7.6). */
export async function runSchedulerTick(deps: SchedulerDeps, now = new Date()): Promise<SchedulerTickResult> {
  const published = await sweepDuePublish(deps, now);
  const unpublished = await sweepDueUnpublish(deps, now);
  // Content Releases: publish due scheduled releases on the same tick (shares
  // the content-scheduler queue). Idempotent + batch-bounded like the sweeps
  // above. See .kiro/specs/content-releases design §6.
  const releasesPublished = await sweepDueReleases(deps, now);
  // Scheduled flows: enqueue due cron flows on the same tick (executed by the
  // flow-events consumer). Idempotent — next_run_at advances before enqueue.
  // See .kiro/specs/visual-flow-builder Req 2.
  const flowsEnqueued = await runDueScheduledFlows(
    { db: deps.db, queue: deps.queue, scope: deps.scope, tenantGate: deps.tenantGate },
    now,
  );
  return { published, unpublished, releasesPublished, flowsEnqueued };
}

export type RetentionAction = 'archive' | 'hard_delete' | 'crypto_shred';

export interface RetentionPolicy {
  collection: string;
  maxAgeDays: number;
  action: RetentionAction;
  /** Age anchor column; defaults to createdAt. */
  anchor?: 'createdAt' | 'updatedAt';
}

function parsePolicies(value: unknown): RetentionPolicy[] {
  const arr = Array.isArray(value)
    ? value
    : Array.isArray((value as { policies?: unknown })?.policies)
      ? (value as { policies: unknown[] }).policies
      : [];
  return arr.filter(
    (p): p is RetentionPolicy =>
      typeof p === 'object' &&
      p !== null &&
      typeof (p as RetentionPolicy).collection === 'string' &&
      typeof (p as RetentionPolicy).maxAgeDays === 'number' &&
      ['archive', 'hard_delete', 'crypto_shred'].includes((p as RetentionPolicy).action),
  );
}

/**
 * Apply per-collection retention policies across all sites (Req 12). For each
 * policy, items older than `maxAgeDays` from the anchor are archived,
 * hard-deleted, or crypto-shredded; each run audits `retention_applied`.
 * Idempotent — re-running re-selects only still-matching rows.
 */
export async function sweepRetention(deps: SchedulerDeps, now = new Date()): Promise<number> {
  const rows = await deps.db
    .select({ siteId: settings.siteId, value: settings.value })
    .from(settings)
    .where(and(eq(settings.key, 'retention.policies'), siteScopeWhere(settings.siteId, deps.scope)));

  let applied = 0;
  for (const row of rows) {
    const policies = parsePolicies(row.value);
    if (policies.length === 0) continue;
    if (deps.tenantGate && !(await deps.tenantGate.allows(row.siteId, 'write'))) continue;
    // System context: retention sweep is a scheduled flow with no user
    // principal; it runs with system privileges over the whole site.
    const svc = itemServiceForSystem(
      { db: deps.db, siteId: row.siteId, search: deps.search, queue: deps.queue },
      'scheduler',
    );

    for (const policy of policies) {
      const [coll] = await deps.db
        .select({ id: collections.id, name: collections.name })
        .from(collections)
        .where(and(scopeSite(collections.siteId, row.siteId), eq(collections.name, policy.collection)))
        .limit(1);
      if (!coll) continue;

      const cutoff = new Date(now.getTime() - policy.maxAgeDays * 86_400_000);
      const anchorCol = policy.anchor === 'updatedAt' ? items.updatedAt : items.createdAt;
      const due = await deps.db
        .select({ id: items.id })
        .from(items)
        .where(
          and(
            scopeSite(items.siteId, row.siteId),
            eq(items.collectionId, coll.id),
            isNull(items.deletedAt),
            lte(anchorCol, cutoff),
          ),
        )
        .limit(500);
      if (due.length === 0) continue;

      let count = 0;
      const archived: string[] = [];
      const searchRemoval = newSearchRemovalReport();
      for (const it of due) {
        if (policy.action === 'archive') {
          const r = await deps.db
            .update(items)
            .set({ status: 'archived', updatedAt: new Date(), version: nextItemVersion() })
            .where(and(eq(items.siteId, row.siteId), eq(items.id, it.id), ne(items.status, 'archived')))
            .returning({ id: items.id });
          if (r.length > 0) {
            count += 1;
            archived.push(it.id);
          }
        } else if (policy.action === 'crypto_shred') {
          if (await svc.cryptoShred(policy.collection, it.id, searchRemoval)) count += 1;
        } else {
          if (await svc.hardDelete(policy.collection, it.id, searchRemoval)) count += 1;
        }
      }

      await svc.announceDirectUpdate(policy.collection, archived, ['status']);

      if (count > 0) {
        await new AuditLogger({ db: deps.db, siteId: row.siteId }).write({
          event: 'retention_applied',
          requestId: null,
          metadata: {
            siteId: row.siteId, collection: policy.collection, action: policy.action, recordCount: count,
            // The rows are gone either way; ids the engine did not confirm are listed for the operator.
            ...(policy.action === 'archive' ? {} : { search: auditSearchRemoval(searchRemoval) }),
          },
        });
        applied += count;
      }
    }
  }
  return applied;
}

/**
 * Long-lived runtime consumer (Docker/Node). Mirrors the veto worker. A tick
 * names no site, so it runs once per database (#1110): without a resolver
 * that is one pass on `deps.db` with no scope, exactly the old tick.
 */
export function registerSchedulerWorker(deps: SchedulerDeps): void {
  deps.queue?.process(SCHEDULER_QUEUE, async () => {
    await forEachSiteDatabase(
      deps.db,
      (pass) => runSchedulerTick({ ...deps, db: pass.db, scope: pass.scope }),
      { tag: 'content-scheduler' },
    );
  });
}
