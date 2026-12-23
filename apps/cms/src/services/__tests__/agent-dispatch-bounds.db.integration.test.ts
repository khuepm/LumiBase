import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { agentGoals, agentRuns, collections, contentIntents, fields, items, settings, sites, type Database } from '@lumibase/database';
import type { AuthorizeRequest, EntitlementResolver } from '@lumibase/contracts/platform';
import { MemoryCacheProvider, type QueueProvider, type RuntimeContext } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { CONTENT_OS_SETTINGS_KEY } from '../feature-flags';
import { DriftService } from '../drift-service';
import { KillSwitchService } from '../kill-switch-service';
import * as dispatch from '../goal-dispatch-service';
import { GoalDispatchService, decideGoalAction, runGoalDispatchTick, type GoalDispatchTickResult } from '../goal-dispatch-service';
import { register } from '../../routes/metrics';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../platform/registry';
import { unlimitedSnapshot } from '../../platform/defaults';

/**
 * Bounds of reconciler dispatch, second review (security hardening, agent
 * budgets). Every case runs the REAL `dispatchReconcilerGoals` loop: the slow
 * part is injected BELOW it (the queue's `enqueue`, the kill-switch read), so
 * the per-site deadline, the break and the rotation are what is measured.
 *
 *  C1  a visited site always advances at least one goal, and work a tick leaves
 *      behind is counted, logged and metered — never reported as "served";
 *  C2  one time budget for the whole tick, across every database pass;
 *  C3  the deadline and the rotation, measured on the real loop;
 *  C4  deferral backoff: capped at an hour, measured from the finish, jittered,
 *      filtered in SQL, never a block (round 2, C-B1);
 *  F6  a site whose pass throws is counted, logged and metered;
 *  C6  dispatched runs are admitted by the `agent.runs` entitlement.
 *
 * Real PostgreSQL; no model or outbound call is made (the queue records jobs).
 */

const SITES = ['site_adx_a', 'site_adx_b', 'site_adx_c', 'site_adx_d'];
const COLLECTION = 'articles';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface RecordingQueue { provider: QueueProvider; jobs: Array<Record<string, unknown>> }
function recordingQueue(delayMs = 0): RecordingQueue {
  const jobs: Array<Record<string, unknown>> = [];
  const provider = {
    enqueue: async (_queue: string, _name: string, data: unknown) => {
      if (delayMs > 0) await sleep(delayMs);
      jobs.push(data as Record<string, unknown>);
      return 'job';
    },
    process: () => undefined,
    getStatus: async () => null,
  } as unknown as QueueProvider;
  return { provider, jobs };
}

async function counter(name: string, labels: Record<string, string>): Promise<number> {
  const metric = (await register.getMetricsAsJSON()).find((m) => m.name === name);
  const values = (metric?.values ?? []) as Array<{ value: number; labels: Record<string, string> }>;
  return values.find((v) => Object.entries(labels).every(([k, val]) => v.labels[k] === val))?.value ?? 0;
}

describe('deferral backoff — bounded, from the finish, jittered (pure)', () => {
  const base = { repairPhase: null, draftExists: false, driftStatus: 'open', latestRunStatus: 'cancelled', latestRunStopReason: 'deferred' } as const;

  it('never blocks on a deferral streak: past 24 in a row the goal is still re-dispatched at the hour cap', () => {
    // A deferral is the counter or the load guard saying "not now". Blocking
    // after a streak (round 1: DEFERRAL_LIMIT at 24) turned a counter outage of
    // ~19 h into a lock-out of every reconciler goal that only a per-goal manual
    // retry ended. The hourly cap already bounds the cost (<= 24 runs/goal/day).
    for (const streak of [23, 24, 25, 48, 500]) {
      expect(decideGoalAction({ ...base, deferredStreak: streak, latestRunFinishedAgeMs: dispatch.MAX_DEFERRAL_BACKOFF_MS }))
        .toEqual({ action: 'dispatch_draft' });
      expect(decideGoalAction({ ...base, deferredStreak: streak, latestRunFinishedAgeMs: 30 * 60_000 }))
        .toEqual({ action: 'skip', reason: 'DEFERRED_BACKOFF' });
    }
  });

  it('measures the wait from when the deferred run finished, not from when it was created', () => {
    // Created two hours ago, deferred (finished) one minute ago, fifth in a row.
    expect(decideGoalAction({ ...base, deferredStreak: 5, latestRunAgeMs: 2 * 3_600_000, latestRunFinishedAgeMs: 60_000 }))
      .toEqual({ action: 'skip', reason: 'DEFERRED_BACKOFF' });
    expect(decideGoalAction({ ...base, deferredStreak: 5, latestRunAgeMs: 2 * 3_600_000, latestRunFinishedAgeMs: 16 * 60_000 }))
      .toEqual({ action: 'dispatch_draft' });
  });

  it('jitters the wait per goal, only ever shortening it (the hour stays the cap)', () => {
    const waits = ['g1', 'g2', 'g3', 'g4', 'g5'].map((id) => dispatch.deferralBackoffMs(5, dispatch.deferralJitter(id, 5)));
    expect(new Set(waits).size).toBeGreaterThan(1);
    for (const wait of waits) {
      expect(wait).toBeLessThanOrEqual(16 * 60_000);
      expect(wait).toBeGreaterThanOrEqual(12 * 60_000);
    }
    expect(dispatch.deferralBackoffMs(30, 0)).toBe(dispatch.MAX_DEFERRAL_BACKOFF_MS);
    expect(dispatch.deferralBackoffMs(30, 0.99)).toBeLessThanOrEqual(dispatch.MAX_DEFERRAL_BACKOFF_MS);
  });
});

describe.skipIf(!hasDbIntegrationUrl)('reconciler dispatch bounds — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-dispatch-bounds');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(inArray(sites.id, SITES)).catch(() => undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetPlatformSeamsForTests();
  });
  beforeEach(async () => {
    await db.delete(sites).where(inArray(sites.id, SITES));
    for (const id of SITES) {
      await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id, name: id });
      await db.insert(settings).values({ siteId: id, key: CONTENT_OS_SETTINGS_KEY, value: { reconciler: true }, scope: 'site' });
    }
  });

  /** `count` items missing a translation under one intent → `count` reconciler goals. */
  async function seedGoals(siteId: string, count: number, budget: Record<string, unknown> = { maxGoalsPerCycle: 50 }) {
    const [coll] = await db.insert(collections).values({ siteId, name: COLLECTION, label: 'Articles' }).returning({ id: collections.id });
    await db.insert(fields).values([
      { siteId, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' },
      { siteId, collectionId: coll!.id, name: 'translations', type: 'json', interface: 'input' },
    ]);
    const [intent] = await db
      .insert(contentIntents)
      .values({
        siteId,
        name: `adx-${Math.random().toString(36).slice(2, 8)}`,
        collection: COLLECTION,
        rules: [{ type: 'translations', fields: ['translations'], locales: ['en', 'vi'] }],
        schedule: '0 * * * *',
        budget,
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

  async function runsPerSite(): Promise<Map<string, number>> {
    const rows = await db.select({ siteId: agentRuns.siteId }).from(agentRuns).where(inArray(agentRuns.siteId, SITES));
    const counts = new Map<string, number>();
    for (const row of rows) counts.set(row.siteId, (counts.get(row.siteId) ?? 0) + 1);
    return counts;
  }

  it('C1: a visited site advances at least one goal even when its share expires first; the rest is counted, logged and metered', async () => {
    for (const site of SITES) await seedGoals(site, 2);
    // Slow DB, simulated below the loop: the kill-switch read takes longer than
    // a site's share (400 ms / 4 sites = 100 ms).
    const realFrozen = KillSwitchService.prototype.isSiteFrozen;
    vi.spyOn(KillSwitchService.prototype, 'isSiteFrozen').mockImplementation(async function (this: KillSwitchService) {
      await sleep(150);
      return realFrozen.call(this);
    });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const sitesBefore = await counter('lumibase_agent_dispatch_deferred_total', { kind: 'site' });
    const goalsBefore = await counter('lumibase_agent_dispatch_deferred_total', { kind: 'goal' });

    const summary = await runGoalDispatchTick({ db, queue: recordingQueue().provider, scope: { include: SITES }, budgetMs: 400 });

    const served = [...(await runsPerSite()).entries()].filter(([, n]) => n > 0);
    expect(served.length, 'no site advanced: a silent stall').toBeGreaterThan(0);
    // "served" means work moved; a visit that advanced nothing is deferred.
    expect(summary.sites).toBe(served.length);
    expect(summary.dispatched).toBe(served.length);
    expect(summary.sites + (summary.deferredSites ?? 0)).toBe(SITES.length);
    expect(summary.deferredSites ?? 0).toBeGreaterThan(0);
    expect(summary.deferredGoals ?? 0).toBeGreaterThan(0);
    expect(warn).toHaveBeenCalledWith('[goal-dispatch] tick budget exhausted', expect.stringContaining('deferredSites'));
    expect(await counter('lumibase_agent_dispatch_deferred_total', { kind: 'site' })).toBe(sitesBefore + (summary.deferredSites ?? 0));
    expect(await counter('lumibase_agent_dispatch_deferred_total', { kind: 'goal' })).toBe(goalsBefore + (summary.deferredGoals ?? 0));
  });

  it('C2: one budget for the whole tick — a later database pass does not get a fresh one', async () => {
    for (const site of SITES) await seedGoals(site, 1);
    const queue = recordingQueue(250);
    // Two database passes, run the way serve.ts runs them: one `deadline` for
    // the tick, then `runGoalDispatchTick` once per pass (forEachSiteDatabase).
    const passes = [{ include: SITES.slice(0, 2) }, { include: SITES.slice(2) }];
    const deadline = Date.now() + 400;
    const started = Date.now();
    const summaries: GoalDispatchTickResult[] = [];
    for (const scope of passes) summaries.push(await runGoalDispatchTick({ db, queue: queue.provider, scope, deadline }));
    expect(Date.now() - started).toBeLessThan(1_200);
    expect(summaries[1]!.sites).toBe(0);
    expect(summaries[1]!.deferredSites).toBe(2);
    expect(queue.jobs.map((job) => job['siteId']).sort()).toEqual(SITES.slice(0, 2).sort());
  });

  it('C2 wiring: the Node cron computes the deadline once per tick, outside the database loop', () => {
    const serve = readFileSync(join(__dirname, '..', '..', 'serve.ts'), 'utf8');
    const block = serve.slice(serve.indexOf("'goal-dispatch',"), serve.indexOf('deployment-poll'));
    const deadlineAt = block.indexOf('const deadline = Date.now() + GOAL_DISPATCH_TICK_BUDGET_MS;');
    expect(deadlineAt).toBeGreaterThan(-1);
    expect(deadlineAt).toBeLessThan(block.indexOf("perDatabase('goal-dispatch'"));
    expect(block).toContain('runGoalDispatchTick({ ...goalDispatchDeps, db: pass.db, scope: pass.scope, deadline })');
  });

  it('C3: the real loop stops at its deadline, leaves unreached goals unstamped, and serves them next tick', async () => {
    for (const site of SITES) await seedGoals(site, 2);
    const slow = recordingQueue(200);
    const first = await runGoalDispatchTick({ db, queue: slow.provider, scope: { include: SITES }, budgetMs: 500 });

    // One goal per visited site: each site's share ran out after its first goal.
    expect(first.dispatched).toBe(first.sites);
    expect(first.deferredSites ?? 0).toBeGreaterThan(0);
    expect(first.sites + (first.deferredSites ?? 0)).toBe(SITES.length);
    const visited = new Set(slow.jobs.map((job) => String(job['siteId'])));
    const unvisited = SITES.filter((site) => !visited.has(site));
    expect(unvisited.length).toBe(first.deferredSites);
    // Goals the loop did not reach keep their rotation key.
    const untouched = await db.select({ id: agentGoals.id }).from(agentGoals)
      .where(and(inArray(agentGoals.siteId, unvisited), sql`${agentGoals.dispatchAttemptedAt} is not null`));
    expect(untouched).toEqual([]);

    // Next tick, plenty of time: everything left behind is served, nothing twice.
    // (Cross-site order on equal rotation keys falls back to siteId — a known
    // follow-up, not asserted here.)
    const fast = recordingQueue();
    const second = await runGoalDispatchTick({ db, queue: fast.provider, scope: { include: SITES } });
    expect(second.deferredSites ?? 0).toBe(0);
    expect(first.dispatched + second.dispatched).toBe(SITES.length * 2);
    const goalsDispatched = [...slow.jobs, ...fast.jobs].map((job) => String(job['goalId']));
    expect(new Set(goalsDispatched).size).toBe(SITES.length * 2);
    for (const site of unvisited) expect(fast.jobs.filter((job) => job['siteId'] === site)).toHaveLength(2);
  });

  it('C4: a deferred goal is stamped when the run settles and filtered out of the dispatch query', async () => {
    const site = SITES[0]!;
    // A declared write budget and no counter: the write fails closed → deferred.
    const { goalIds } = await seedGoals(site, 2, { maxGoalsPerCycle: 50, maxWritesPerMinute: 5 });
    const queue = recordingQueue();
    const service = new GoalDispatchService({ db, siteId: site, queue: queue.provider });
    expect((await service.dispatchReconcilerGoals(1)).dispatched).toBe(1);
    const job = queue.jobs[0]!;
    const { processAgentRunJob } = await import('../agent-run-worker');
    await processAgentRunJob({ db, env: { LUMIBASE_ENV: 'development' } }, job as never);

    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.id, String(job['runId'])));
    expect(run).toMatchObject({ status: 'cancelled', metrics: expect.objectContaining({ stopReason: 'deferred' }) });
    const [deferred] = await db.select().from(agentGoals).where(eq(agentGoals.id, String(job['goalId'])));
    const until = Date.parse(String((deferred!.metadata as Record<string, unknown>)['deferredUntil']));
    expect(until - run!.finishedAt!.getTime()).toBeGreaterThan(40_000);
    expect(until - run!.finishedAt!.getTime()).toBeLessThanOrEqual(60_000);
    // The streak is visible on the goal (GET /agent/goals returns metadata).
    expect((deferred!.metadata as Record<string, unknown>)['deferredStreak']).toBe(1);

    // limit 1: the waiting goal does not take the slot; the other goal is served.
    const other = goalIds.find((id) => id !== job['goalId'])!;
    const next = await service.dispatchReconcilerGoals(1);
    expect(next.outcomes.map((o) => o.goalId)).toEqual([other]);
    expect(next.dispatched).toBe(1);

    // Once the wait is over it is fetched and re-dispatched.
    const later = new GoalDispatchService({ db, siteId: site, queue: queue.provider, now: () => new Date(until + 1_000) });
    const after = await later.dispatchReconcilerGoals(5);
    expect(after.outcomes.find((o) => o.goalId === job['goalId'])).toMatchObject({ action: 'dispatch_draft' });
  });

  it('C4: after 30 consecutive deferrals the goal is re-dispatched, never blocked', async () => {
    const site = SITES[0]!;
    const { goalIds } = await seedGoals(site, 1);
    const goalId = goalIds[0]!;
    const start = Date.now() - 20 * 3_600_000;
    for (let n = 0; n < 30; n++) {
      await db.insert(agentRuns).values({
        siteId: site, goalId, agentName: 'translator', status: 'cancelled',
        metrics: { stopReason: 'deferred' },
        createdAt: new Date(start + n * 60_000), finishedAt: new Date(start + n * 60_000 + 1_000),
      });
    }
    const queue = recordingQueue();
    const result = await new GoalDispatchService({ db, siteId: site, queue: queue.provider }).dispatchReconcilerGoals();
    expect(result.outcomes).toEqual([expect.objectContaining({ goalId, action: 'dispatch_draft' })]);
    expect(queue.jobs).toHaveLength(1);
    const [goal] = await db.select().from(agentGoals).where(eq(agentGoals.id, goalId));
    expect(goal!.status).not.toBe('blocked');
    expect((goal!.metadata as Record<string, unknown>)['blockedReason']).toBeUndefined();
  });

  it('F6: a site whose pass throws is counted as failed, logged and metered — not lost', async () => {
    await seedGoals(SITES[0]!, 1);
    await seedGoals(SITES[1]!, 1);
    const real = GoalDispatchService.prototype.dispatchReconcilerGoals;
    vi.spyOn(GoalDispatchService.prototype, 'dispatchReconcilerGoals').mockImplementation(async function (
      this: GoalDispatchService,
      ...args: Parameters<GoalDispatchService['dispatchReconcilerGoals']>
    ) {
      if ((this as unknown as { deps: { siteId: string } }).deps.siteId === SITES[0]) throw new Error('site pass exploded');
      return real.apply(this, args);
    });
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const before = await counter('lumibase_agent_dispatch_site_failures_total', {});

    const summary = await runGoalDispatchTick({ db, queue: recordingQueue().provider, scope: { include: SITES.slice(0, 2) } });
    expect(summary).toMatchObject({ sites: 1, dispatched: 1, failedSites: 1 });
    expect(await counter('lumibase_agent_dispatch_site_failures_total', {})).toBe(before + 1);
    expect(errors.mock.calls.some((call) => String(call[0]).includes('site pass failed') && String(call[1]).includes(SITES[0]!))).toBe(true);
  });

  describe('C6: the agent.runs entitlement', () => {
    const asked: AuthorizeRequest[] = [];
    const resolver = (allowed: boolean): EntitlementResolver<RuntimeContext> => ({
      resolve: async (_ctx, organizationId) => unlimitedSnapshot(organizationId),
      authorize: async (_ctx, req) => {
        asked.push(req);
        return allowed || req.dimension !== 'agent.runs'
          ? { allowed: true }
          : { allowed: false, code: 'LIMIT_EXCEEDED', dimension: req.dimension, limit: 0, retryable: false };
      },
    });
    const runtime = () => ({ cache: new MemoryCacheProvider() }) as unknown as RuntimeContext;

    beforeEach(() => {
      asked.length = 0;
    });

    it('a resolver that refuses agent.runs stops the reconciler dispatcher creating a run', async () => {
      const site = SITES[0]!;
      await seedGoals(site, 1);
      registerPlatformSeams({ entitlements: resolver(false) });
      const queue = recordingQueue();
      const result = await new GoalDispatchService({ db, siteId: site, queue: queue.provider, runtime: runtime() }).dispatchReconcilerGoals();
      expect(result.dispatched).toBe(0);
      expect(result.outcomes).toEqual([expect.objectContaining({ action: 'skip', reason: 'QUOTA_EXCEEDED' })]);
      expect(queue.jobs).toEqual([]);
      expect(await db.select().from(agentRuns).where(eq(agentRuns.siteId, site))).toEqual([]);
      expect(asked.some((req) => req.dimension === 'agent.runs')).toBe(true);
    });

    it('the tick passes the runtime through, so the gate applies to the cron path too', async () => {
      await seedGoals(SITES[0]!, 1);
      registerPlatformSeams({ entitlements: resolver(false) });
      const queue = recordingQueue();
      const summary = await runGoalDispatchTick({ db, queue: queue.provider, scope: { include: [SITES[0]!] }, runtime: runtime() });
      expect(summary.dispatched).toBe(0);
      expect(queue.jobs).toEqual([]);
    });

    it('with an entitlement resolver but no runtime the dispatcher fails closed, visibly', async () => {
      const site = SITES[0]!;
      await seedGoals(site, 1);
      registerPlatformSeams({ entitlements: resolver(true) });
      const result = await new GoalDispatchService({ db, siteId: site, queue: recordingQueue().provider }).dispatchReconcilerGoals();
      expect(result.outcomes).toEqual([expect.objectContaining({ action: 'skip', reason: 'QUOTA_UNAVAILABLE' })]);
    });

    it('positive control: a resolver that allows is asked once per run and the run is dispatched', async () => {
      const site = SITES[0]!;
      await seedGoals(site, 1);
      registerPlatformSeams({ entitlements: resolver(true) });
      const queue = recordingQueue();
      const result = await new GoalDispatchService({ db, siteId: site, queue: queue.provider, runtime: runtime() }).dispatchReconcilerGoals();
      expect(result.dispatched).toBe(1);
      expect(queue.jobs).toHaveLength(1);
      expect(asked.filter((req) => req.dimension === 'agent.runs')).toEqual([
        expect.objectContaining({ surface: 'agent', tenant: expect.objectContaining({ siteId: site }) }),
      ]);
    });
  });
});
