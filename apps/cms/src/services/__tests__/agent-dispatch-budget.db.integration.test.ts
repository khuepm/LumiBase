import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { agentGoals, agentRuns, collections, contentIntents, fields, items, settings, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { CONTENT_OS_SETTINGS_KEY } from '../feature-flags';
import { DriftService } from '../drift-service';
import { GoalDispatchService, decideGoalAction, runGoalDispatchTick } from '../goal-dispatch-service';

/**
 * Reconciler dispatch spend (security hardening, agent budgets).
 *
 *  - A goal whose runs keep ending `deferred` is re-dispatched with an
 *    exponential backoff, not on every tick (a run row + a queue job a minute).
 *  - Verifying N goals of one intent runs ONE full-collection drift scan per
 *    pass, not N.
 *  - A dispatch pass has a wall-clock budget shared between sites, so one slow
 *    site cannot hold every other tenant's dispatch.
 *
 * Real PostgreSQL; the queue is an in-memory recorder.
 */

const SITES = ['site_adb_a', 'site_adb_b', 'site_adb_c', 'site_adb_d'];
const COLLECTION = 'articles';

const queue = () => ({ enqueue: async () => 'job', process: () => undefined }) as never;

describe('deferral backoff (pure decision)', () => {
  const base = { repairPhase: null, draftExists: false, driftStatus: 'open', latestRunStatus: 'cancelled', latestRunStopReason: 'deferred' } as const;

  it('does not re-dispatch a repeatedly deferred goal on every tick', () => {
    // Fifth deferral in a row, one minute after the last: wait 16 minutes.
    expect(decideGoalAction({ ...base, deferredStreak: 5, latestRunAgeMs: 60_000 })).toEqual({ action: 'skip', reason: 'DEFERRED_BACKOFF' });
    expect(decideGoalAction({ ...base, deferredStreak: 5, latestRunAgeMs: 16 * 60_000 })).toEqual({ action: 'dispatch_draft' });
    // The wait is capped at an hour, however long the streak.
    expect(decideGoalAction({ ...base, deferredStreak: 12, latestRunAgeMs: 3_600_000 })).toEqual({ action: 'dispatch_draft' });
  });

  it('positive control: the first deferral is retried on the next tick', () => {
    expect(decideGoalAction({ ...base, deferredStreak: 1, latestRunAgeMs: 61_000 })).toEqual({ action: 'dispatch_draft' });
  });

  it('counts 1 000 consecutive ticks under backpressure: re-dispatches stay logarithmic', () => {
    // Simulate one tick a minute for 1 000 minutes; each dispatch is deferred again.
    let streak = 1;
    let lastRunAt = 0;
    let dispatches = 0;
    for (let minute = 1; minute <= 1_000; minute++) {
      const decision = decideGoalAction({ ...base, deferredStreak: streak, latestRunAgeMs: (minute - lastRunAt) * 60_000 });
      if (decision.action === 'dispatch_draft') {
        dispatches += 1;
        streak += 1;
        lastRunAt = minute;
      }
    }
    expect(dispatches).toBeLessThan(30);
  });
});

describe.skipIf(!hasDbIntegrationUrl)('reconciler dispatch budget — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-dispatch-budget');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(inArray(sites.id, SITES)).catch(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  beforeEach(async () => {
    await db.delete(sites).where(inArray(sites.id, SITES));
    for (const id of SITES) {
      await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id, name: id });
      await db.insert(settings).values({ siteId: id, key: CONTENT_OS_SETTINGS_KEY, value: { reconciler: true }, scope: 'site' });
    }
  });

  /** `count` items missing a translation under one intent → `count` reconciler goals. */
  async function seedGoals(siteId: string, count: number): Promise<{ intentId: string; goalIds: string[] }> {
    const [coll] = await db.insert(collections).values({ siteId, name: COLLECTION, label: 'Articles' }).returning({ id: collections.id });
    await db.insert(fields).values([
      { siteId, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' },
      { siteId, collectionId: coll!.id, name: 'translations', type: 'json', interface: 'input' },
    ]);
    const [intent] = await db
      .insert(contentIntents)
      .values({
        siteId,
        name: `adb-${Math.random().toString(36).slice(2, 8)}`,
        collection: COLLECTION,
        rules: [{ type: 'translations', fields: ['translations'], locales: ['en', 'vi'] }],
        schedule: '0 * * * *',
        budget: { maxGoalsPerCycle: 50 },
        autonomyCap: 2,
        status: 'active',
      })
      .returning({ id: contentIntents.id });
    for (let n = 0; n < count; n++) {
      await db.insert(items).values({ siteId, collectionId: coll!.id, status: 'published', data: { title: `T${n}`, translations: { en: `Hello ${n}` } } });
    }
    const { ReconcilerService } = await import('../reconciler-service');
    await new DriftService({ db, siteId }).scanIntent(intent!.id);
    await new ReconcilerService({ db, siteId }).reconcileIntent(intent!.id);
    const goals = await db.select({ id: agentGoals.id }).from(agentGoals).where(and(eq(agentGoals.siteId, siteId), eq(agentGoals.intentId, intent!.id)));
    return { intentId: intent!.id, goalIds: goals.map((g) => g.id) };
  }

  it('verifies every goal of an intent from one drift scan per pass', async () => {
    const site = SITES[0]!;
    const { goalIds } = await seedGoals(site, 5);
    expect(goalIds).toHaveLength(5);
    // Each goal's promote succeeded and its draft branch is gone: verify phase.
    for (const goalId of goalIds) {
      await db
        .update(agentGoals)
        .set({ metadata: sql`coalesce(${agentGoals.metadata}, '{}'::jsonb) || '{"repairPhase":"promoting"}'::jsonb` })
        .where(eq(agentGoals.id, goalId));
      await db.insert(agentRuns).values({ siteId: site, goalId, agentName: 'translator', status: 'succeeded' });
    }
    const scans = vi.spyOn(DriftService.prototype, 'scanIntent');
    const result = await new GoalDispatchService({ db, siteId: site, queue: queue() }).dispatchReconcilerGoals(25);
    expect(result.outcomes.length).toBe(5);
    expect(scans).toHaveBeenCalledTimes(1);
  });

  it('a pass stops at its time budget instead of serving one slow site after another', async () => {
    for (const site of SITES) await seedGoals(site, 1);
    const visited: string[] = [];
    vi.spyOn(GoalDispatchService.prototype, 'dispatchReconcilerGoals').mockImplementation(async function (this: GoalDispatchService) {
      visited.push((this as unknown as { deps: { siteId: string } }).deps.siteId);
      await new Promise((resolve) => setTimeout(resolve, 300));
      return { dispatched: 0, completed: 0, skipped: 0, blocked: 0, outcomes: [] };
    });
    const started = Date.now();
    const summary = await runGoalDispatchTick({ db, queue: queue(), scope: { include: SITES }, budgetMs: 500 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(visited.length).toBeLessThan(SITES.length);
    expect((summary as { deferredSites?: number }).deferredSites).toBe(SITES.length - visited.length);
  });

  it('positive control: with time to spare every site is served', async () => {
    for (const site of SITES) await seedGoals(site, 1);
    const summary = await runGoalDispatchTick({ db, queue: queue(), scope: { include: SITES } });
    expect(summary.sites).toBe(SITES.length);
    expect(summary.dispatched).toBe(SITES.length);
  });
});
