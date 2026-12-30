import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { v7 as uuidv7 } from 'uuid';
import { agentApprovals, agentGoals, agentRuns, aiApprovals, collections, contentIntents, fields, items, settings, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { EXPIRY_PROBE, HOUR, ago, ahead, approvalFixture } from '../../__tests__/helpers/approval-fixture';
import { CORE_SKILLS } from '../ai-harness';
import { AgentRunService } from '../agent-run-service';
import { processAgentRunJob } from '../agent-run-worker';
import { MAX_PENDING_APPROVALS_PER_AGENT, MAX_PENDING_APPROVALS_PER_SITE, sweepExpiredApprovals } from '../approval-claim-sweeper';
import { DriftService } from '../drift-service';
import { GoalDispatchService } from '../goal-dispatch-service';
import { ReconcilerService } from '../reconciler-service';

describe.skipIf(!hasDbIntegrationUrl)('approval expiry sweep — DB integration', () => {
  let db: Database;
  const f = approvalFixture(() => db, 'appr_sweep');
  const ran = vi.fn(async () => ({ ran: true }));
  const sweep = (over = {}) => sweepExpiredApprovals({ db, scope: { include: [f.SITE, f.OTHER] }, ...over });

  beforeAll(async () => {
    db = await connectDbIntegration('approval-expiry-sweep');
  });
  beforeEach(async () => {
    ran.mockClear();
    f.registerProbe(ran);
    await f.setup();
  });
  afterEach(() => {
    delete CORE_SKILLS[EXPIRY_PROBE];
  });
  afterAll(async () => {
    if (db) await f.cleanup();
  });

  async function overdue(over = {}) {
    const parked = await f.park(over);
    await f.setDeadline(parked.agentId, ago(1_000));
    return parked;
  }
  /** Two approvals waiting in the same run. */
  async function pair(secondDeadline: Date) {
    const first = await overdue();
    const second = await f.park();
    await db.update(agentApprovals).set({ runId: first.runId, expiresAt: secondDeadline }).where(eq(agentApprovals.id, second.agentId));
    return { first, second };
  }

  it('closes the approval, its stored action, its tool call and its run', async () => {
    const parked = await overdue();
    expect(await sweep()).toEqual([{ approvalId: parked.agentId, siteId: f.SITE, runId: parked.runId, runFailed: true }]);
    expect(await f.approval(parked.agentId)).toMatchObject({ status: 'expired', decidedBy: null, decisionReason: 'Not decided before the deadline.' });
    expect((await f.legacy(parked.legacyId)).status).toBe('expired');
    expect(await f.toolCall(parked.toolCallId)).toMatchObject({ status: 'denied', error: 'Approval expired before a decision.' });
    const run = await f.run(parked.runId);
    expect(run).toMatchObject({ status: 'failed', metrics: { stopReason: 'approval_expired', approvalId: parked.agentId } });
    expect((await f.events('approval.expired')).map((e) => e.payload)).toMatchObject([{ approvalId: parked.agentId, toolName: EXPIRY_PROBE, runFailed: true }]);
    expect(ran).not.toHaveBeenCalled();
    expect(await sweep()).toEqual([]);
  });

  it('leaves alone what is not due, has no deadline, is being decided, or is another kind', async () => {
    const rows: Array<Partial<typeof agentApprovals.$inferInsert>> = [
      { expiresAt: ahead(HOUR) },
      { expiresAt: null, createdAt: ago(400 * 24 * HOUR) },
      { status: 'deciding', decidedAt: new Date(), expiresAt: ago(HOUR) },
      ...['question', 'veto', 'promotion'].map((kind) => ({ kind, expiresAt: ago(HOUR) })),
    ];
    const before = [];
    for (const row of rows) {
      const { agentId } = await f.park();
      await db.update(agentApprovals).set(row).where(eq(agentApprovals.id, agentId));
      before.push(await f.approval(agentId));
    }
    expect(await sweep()).toEqual([]);
    for (const row of before) expect(await f.approval(row.id)).toEqual(row);
  });

  it('a run fails only when nothing else in it is waiting', async () => {
    const { first, second } = await pair(ahead(HOUR));
    expect((await sweep()).map((e) => e.runFailed)).toEqual([false]);
    expect((await f.approval(second.agentId)).status).toBe('pending');
    expect((await f.run(first.runId)).status).toBe('awaiting_approval');
    await f.setDeadline(second.agentId, ago(1_000));
    expect((await sweep()).map((e) => e.runFailed)).toEqual([true]);
    expect((await f.run(first.runId)).status).toBe('failed');
  });

  it('two sweeps expiring the last two approvals of a run at the same moment still close it', async () => {
    for (let i = 0; i < 10; i++) {
      const { first, second } = await pair(ahead(HOUR));
      // Each sweep has scanned a different approval; both transactions then
      // start together, and both reach the run before either commits.
      let arrived = 0;
      let release = () => {};
      const together = new Promise<void>((resolve) => (release = resolve));
      let scanned = () => {};
      const firstScanned = new Promise<void>((resolve) => (scanned = resolve));
      const gated = new Proxy(db, {
        get(target, key) {
          if (key !== 'transaction') return Reflect.get(target, key);
          return async (cb: (tx: Database) => Promise<unknown>) => {
            scanned();
            if (++arrived === 2) release();
            await together;
            return target.transaction((tx) => cb(tx as unknown as Database));
          };
        },
      });
      const one = sweep({ db: gated });
      await firstScanned;
      await f.setDeadline(second.agentId, ago(5_000));
      const two = sweep({ db: gated, now: () => ago(3_000) });
      await Promise.all([one, two]);
      expect((await f.approval(first.agentId)).status).toBe('expired');
      expect((await f.approval(second.agentId)).status).toBe('expired');
      expect((await f.run(first.runId)).status, `round ${i}`).toBe('failed');
    }
  });

  it('approving and expiring the same approval: exactly one happens', async () => {
    const outcomes = { approved: 0, expired: 0 };
    for (let i = 0; i < 50; i++) {
      ran.mockClear();
      const parked = await f.park();
      const deadline = ahead(3 + (i % 25));
      await f.setDeadline(parked.agentId, deadline);
      const [decision] = await Promise.all([
        f.harness().executeApproved(parked.legacyId, f.ADMIN, ['admin'], { kind: 'human', userId: f.ADMIN }),
        // The sweep's clock is ahead, as another machine's can be.
        sweep({ now: () => new Date(deadline.getTime() + 1) }),
      ]);
      const { status } = await f.approval(parked.agentId);
      if (status === 'approved') {
        expect(decision.status).toBe('executed');
        expect(ran).toHaveBeenCalledTimes(1);
        outcomes.approved++;
      } else {
        expect(status).toBe('expired');
        expect(decision).toMatchObject({ status: 'denied' });
        expect(ran).not.toHaveBeenCalled();
        outcomes.expired++;
      }
    }
    expect(outcomes.approved + outcomes.expired).toBe(50);
  });

  it('announces a deadline once: in its last 24 hours, or the last half of a shorter one', async () => {
    const minute = 60_000;
    const seeds: Array<[label: string, createdAt: Date, expiresAt: Date | null, announced: boolean]> = [
      ['7 days, 23 hours left', ago(145 * HOUR), ahead(23 * HOUR), true],
      ['7 days, 25 hours left', ago(143 * HOUR), ahead(25 * HOUR), false],
      ['2 hours, 90 minutes left', ago(30 * minute), ahead(90 * minute), false],
      ['2 hours, 50 minutes left', ago(70 * minute), ahead(50 * minute), true],
      ['no deadline', ago(400 * 24 * HOUR), null, false],
    ];
    const expected: string[] = [];
    for (const [, createdAt, expiresAt, announced] of seeds) {
      const { agentId } = await f.park();
      await db.update(agentApprovals).set({ createdAt, expiresAt }).where(eq(agentApprovals.id, agentId));
      if (announced) expected.push(agentId);
    }
    const question = await f.park();
    await db.update(agentApprovals).set({ kind: 'question', createdAt: ago(HOUR), expiresAt: ahead(minute) }).where(eq(agentApprovals.id, question.agentId));

    const notify = vi.fn();
    expect(await sweep({ notify })).toEqual([]);
    await sweep({ notify });
    expect(notify.mock.calls.map(([siteId, input]) => [siteId, input.entityId]).sort()).toEqual(expected.map((id) => [f.SITE, id]).sort());
    expect(notify.mock.calls[0]![1]).toMatchObject({ kind: 'approval', severity: 'warning', deepLink: expect.stringContaining('entry=approval:') });
    expect(await f.events('approval.expiring')).toHaveLength(2);

    // Reopened: the same approval with a new deadline is announced again.
    await f.setDeadline(expected[0]!, ahead(2 * HOUR));
    await sweep({ notify });
    expect(notify).toHaveBeenCalledTimes(3);
  });

  it.each(['Asia/Ho_Chi_Minh', 'America/Los_Angeles'])('announces the same deadlines once when the database session runs in %s', async (zone) => {
    const minute = 60_000;
    const seed = async (createdAt: Date, expiresAt: Date) => {
      const { agentId } = await f.park();
      await db.update(agentApprovals).set({ createdAt, expiresAt }).where(eq(agentApprovals.id, agentId));
      return agentId;
    };
    const due = [await seed(ago(145 * HOUR), ahead(23 * HOUR)), await seed(ago(70 * minute), ahead(50 * minute))];
    await seed(ago(30 * minute), ahead(90 * minute));

    const notify = vi.fn();
    await db.transaction(async (tx) => {
      await tx.execute(sql`select set_config('timezone', ${zone}, true)`);
      const inZone = tx as unknown as Database;
      await sweep({ db: inZone, notify });
      await sweep({ db: inZone, notify });
    });
    expect(notify.mock.calls.map(([, input]) => input.entityId).sort()).toEqual([...due].sort());
    expect(await f.events('approval.expiring')).toHaveLength(2);
  });

  it('a failing notice stops nothing', async () => {
    const soon = await f.park();
    await f.setDeadline(soon.agentId, ahead(HOUR));
    await db.update(agentApprovals).set({ createdAt: ago(5 * HOUR) }).where(eq(agentApprovals.id, soon.agentId));
    const due = await overdue();
    const swept = await sweep({ notify: () => { throw new Error('push down'); } });
    expect(swept.map((e) => e.approvalId)).toEqual([due.agentId]);
  });

  it('stays inside its scope', async () => {
    const other = await overdue({ siteId: f.OTHER });
    expect(await sweep({ scope: { include: [f.SITE] } })).toEqual([]);
    expect((await f.approval(other.agentId)).status).toBe('pending');
  });

  it('two sweeps on one approval record it once', async () => {
    await overdue();
    const swept = await Promise.all([sweep(), sweep(), sweep()]);
    expect(swept.flat()).toHaveLength(1);
    expect(await f.events('approval.expired')).toHaveLength(1);
  });

  it('a goal whose approval expired is not started again by the dispatcher', async () => {
    const siteId = f.SITE;
    await db.insert(settings).values({ siteId, key: 'contentOs', value: { reconciler: true } });
    const [posts] = await db.insert(collections).values({ siteId, name: 'articles', label: 'Articles' }).returning();
    await db.insert(fields).values(
      ['title', 'translations'].map((name) => ({ siteId, collectionId: posts!.id, name, type: name === 'title' ? 'string' : 'json', interface: 'input' })),
    );
    await db.insert(items).values({ siteId, collectionId: posts!.id, status: 'published', data: { title: 'T', translations: { en: 'Hello' } } });
    const [intent] = await db
      .insert(contentIntents)
      .values({
        siteId,
        name: 'translate',
        collection: 'articles',
        rules: [{ type: 'translations', fields: ['translations'], locales: ['en', 'vi'] }],
        schedule: '0 * * * *',
        budget: { maxGoalsPerCycle: 5 },
        autonomyCap: 2,
        status: 'active',
      })
      .returning();
    await new DriftService({ db, siteId }).scanIntent(intent!.id);
    await new ReconcilerService({ db, siteId }).reconcileIntent(intent!.id);
    const [goal] = await db.select().from(agentGoals).where(eq(agentGoals.intentId, intent!.id));
    const parked = await overdue();
    await db.update(agentRuns).set({ goalId: goal!.id }).where(eq(agentRuns.id, parked.runId));
    await sweep();

    const enqueue = vi.fn(async () => 'job');
    const dispatch = () => new GoalDispatchService({ db, siteId, queue: { enqueue, process: () => undefined } as never }).dispatchReconcilerGoals(5);
    expect((await dispatch()).outcomes).toMatchObject([{ goalId: goal!.id, action: 'block', reason: 'RUN_FAILED' }]);
    await dispatch();
    expect(enqueue).not.toHaveBeenCalled();
    expect(await db.select().from(agentRuns).where(eq(agentRuns.goalId, goal!.id))).toHaveLength(1);
  });

  it('a run that is no longer waiting keeps its status', async () => {
    const parked = await overdue();
    await db.update(agentRuns).set({ status: 'cancelled' }).where(eq(agentRuns.id, parked.runId));
    expect((await sweep())[0]).toMatchObject({ runFailed: false });
    expect((await f.run(parked.runId)).status).toBe('cancelled');
  });

  it('one failing approval is rolled back whole and does not stop the others', async () => {
    const bad = await overdue();
    const good = await overdue();
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const failing = new Proxy(db, {
      get(target, key) {
        if (key !== 'transaction') return Reflect.get(target, key);
        return (cb: (tx: Database) => Promise<unknown>) =>
          target.transaction(async (tx) => {
            const result = (await cb(tx as unknown as Database)) as { approval?: { id: string } } | null;
            if (result?.approval?.id === bad.agentId) throw new Error('injected');
            return result;
          });
      },
    });
    expect((await sweep({ db: failing })).map((e) => e.approvalId)).toEqual([good.agentId]);
    quiet.mockRestore();
    expect((await f.approval(bad.agentId)).status).toBe('pending');
    expect((await db.select().from(aiApprovals).where(eq(aiApprovals.id, bad.legacyId)))[0]!.status).toBe('pending');
    expect((await f.run(bad.runId)).status).toBe('awaiting_approval');
  });

  it('shares a batch between sites: a backlog on one does not hold back another', async () => {
    // The busy site's approvals are all older, so a batch taken by deadline alone is all theirs.
    const busy = [];
    for (let i = 0; i < 6; i++) {
      const parked = await f.park();
      await f.setDeadline(parked.agentId, ago(HOUR + i * 1_000));
      busy.push(parked.agentId);
    }
    const quiet = await overdue({ siteId: f.OTHER });

    const first = await sweep({ limit: 3 });
    expect(first.map((e) => e.siteId).sort()).toEqual([f.OTHER, f.SITE, f.SITE].sort());
    expect((await f.approval(quiet.agentId)).status).toBe('expired');
    // Within one site the oldest deadline still goes first.
    expect(first.filter((e) => e.siteId === f.SITE).map((e) => e.approvalId)).toEqual([busy[5], busy[4]]);

    // The busy site is not starved either: the rest of its backlog follows.
    expect(await sweep({ limit: 3 })).toHaveLength(3);
    expect(await sweep({ limit: 3 })).toHaveLength(1);
  });

  it('shares the deadline notices between sites the same way', async () => {
    const soon = async (siteId: string, inMs: number) => {
      const parked = await f.park({ siteId });
      await db.update(agentApprovals).set({ createdAt: ago(100 * HOUR), expiresAt: ahead(inMs) }).where(eq(agentApprovals.id, parked.agentId));
      return parked.agentId;
    };
    for (let i = 0; i < 4; i++) await soon(f.SITE, HOUR + i * 1_000);
    const other = await soon(f.OTHER, 5 * HOUR);
    const told: string[] = [];
    await sweep({ limit: 2, notify: (_site: string, input: { entityId?: string }) => void told.push(input.entityId!) });
    expect(told).toHaveLength(2);
    expect(told).toContain(other);
  });

  it('cancelling a run closes the approval it was waiting on', async () => {
    const parked = await f.park();
    const other = await f.park();
    expect(await new AgentRunService(db, f.SITE).cancelRun(parked.runId, 'cancelled_by_user')).toMatchObject({ status: 'cancelled' });

    expect(await f.approval(parked.agentId)).toMatchObject({ status: 'cancelled', decidedBy: null, decisionReason: 'run cancelled: cancelled_by_user' });
    expect((await f.legacy(parked.legacyId)).status).toBe('cancelled');
    expect((await f.toolCall(parked.toolCallId)).status).toBe('denied');
    expect((await f.events('approval.cancelled')).map((e) => e.payload)).toMatchObject([{ approvalId: parked.agentId, runId: parked.runId }]);
    // Another run's approval is not touched, and a closed one is nothing the sweep comes back to.
    expect((await f.approval(other.agentId)).status).toBe('pending');
    await f.setDeadline(parked.agentId, ago(1_000));
    expect(await sweep()).toEqual([]);
    // It cannot be decided any more, and the action does not run.
    const decision = await f.harness().executeApproved(parked.legacyId, f.ADMIN, ['admin'], { kind: 'human', userId: f.ADMIN });
    expect(decision.status).not.toBe('executed');
    expect(ran).not.toHaveBeenCalled();
  });

  it('closes the approval too when the run is cancelled after the decision has claimed it', async () => {
    const parked = await f.park();
    const harness = f.harness();
    const runs = (harness as unknown as { runService: AgentRunService }).runService;
    const isCancelled = runs.isCancelled.bind(runs);
    runs.isCancelled = async (runId: string) => {
      expect((await f.approval(parked.agentId)).status).toBe('deciding');
      await new AgentRunService(db, f.SITE).cancelRun(runId, 'cancelled_by_user');
      return isCancelled(runId);
    };
    const decision = await harness.executeApproved(parked.legacyId, f.ADMIN, ['admin'], { kind: 'human', userId: f.ADMIN });
    expect(decision).toMatchObject({ status: 'denied', message: 'Run was cancelled' });
    expect(await f.approval(parked.agentId)).toMatchObject({ status: 'cancelled', decisionReason: 'run cancelled: decided_after_cancel' });
    expect((await f.legacy(parked.legacyId)).status).toBe('cancelled');
    expect(ran).not.toHaveBeenCalled();
  });

  describe('the number of approvals one agent may have waiting', () => {
    const ask = (agentName = 'expiry-agent', siteId = f.SITE) =>
      f.harness({ siteId }).execute(EXPIRY_PROBE, {}, ['admin'], 'fixture', {
        agentName,
        requestedByPrincipal: { kind: 'principal', ref: { type: 'user', siteId, userId: f.ADMIN } },
      });
    /** One parked approval, and copies of it up to the limit. */
    async function fill(over: Partial<typeof agentApprovals.$inferInsert> = {}) {
      const first = await f.park();
      const template = { ...(await f.approval(first.agentId)), ...over };
      await db.update(agentApprovals).set({ expiresAt: template.expiresAt }).where(eq(agentApprovals.id, first.agentId));
      await db.insert(agentApprovals).values(
        Array.from({ length: MAX_PENDING_APPROVALS_PER_AGENT - 1 }, () => ({ ...template, id: uuidv7(), legacyApprovalId: null })),
      );
      return first;
    }

    it('defers the run that would exceed it, and room comes back as approvals are settled', async () => {
      const first = await fill();
      const refused = await ask();
      expect(refused).toMatchObject({ status: 'denied', code: 'APPROVAL_BACKLOG_FULL' });
      expect(refused.message).toContain(String(MAX_PENDING_APPROVALS_PER_AGENT));
      expect(await db.select().from(agentApprovals).where(eq(agentApprovals.runId, refused.runId!))).toEqual([]);
      expect(await f.run(refused.runId!)).toMatchObject({ status: 'cancelled', metrics: { stopReason: 'deferred' } });
      expect((await f.toolCall(refused.toolCallId!)).status).toBe('denied');
      expect(ran).not.toHaveBeenCalled();

      await db.update(agentApprovals).set({ status: 'rejected' }).where(eq(agentApprovals.id, first.agentId));
      expect((await ask()).status).toBe('pending_approval');
    });

    it('🔒 bounds the site over all agent names, since the caller of a goal chooses the name', async () => {
      const first = await f.park();
      const template = { ...(await f.approval(first.agentId)) };
      const rows = Array.from({ length: MAX_PENDING_APPROVALS_PER_SITE - 1 }, (_, i) => ({
        ...template,
        id: uuidv7(),
        legacyApprovalId: null,
        requestedByAgent: `rotating-${i % 50}`,
      }));
      for (let i = 0; i < rows.length; i += 1_000) await db.insert(agentApprovals).values(rows.slice(i, i + 1_000));
      // A name nobody used yet has no backlog of its own, and is refused all the same.
      const refused = await ask('never-seen-before');
      expect(refused).toMatchObject({ status: 'denied', code: 'APPROVAL_BACKLOG_FULL' });
      expect(refused.message).toContain(`this site already has ${MAX_PENDING_APPROVALS_PER_SITE}`);
      expect(await f.run(refused.runId!)).toMatchObject({ status: 'cancelled', metrics: { stopReason: 'deferred' } });
      expect((await ask('never-seen-before', f.OTHER)).status).toBe('pending_approval');
      await db.update(agentApprovals).set({ status: 'rejected' }).where(eq(agentApprovals.id, first.agentId));
      expect((await ask('never-seen-before')).status).toBe('pending_approval');
    });

    it('does not stop another agent of the site, or the same agent on another site', async () => {
      await fill();
      expect((await ask('another-agent')).status).toBe('pending_approval');
      expect((await ask('expiry-agent', f.OTHER)).status).toBe('pending_approval');
    });

    it('does not count approvals without a deadline: from before the upgrade, or by the policy of the site', async () => {
      await fill({ expiresAt: null });
      expect((await ask()).status).toBe('pending_approval');
      await f.setTtl({ ttlHours: null });
      expect((await ask()).status).toBe('pending_approval');
    });

    it('a queued reconciler run is deferred too, and its goal waits before the next attempt', async () => {
      await fill();
      const run = await new AgentRunService(db, f.SITE).ensureRun({ title: 'Repair', status: 'queued', agentName: 'expiry-agent' });
      await processAgentRunJob({ db, env: { LLM_PROVIDER: 'echo' } } as never, {
        siteId: f.SITE, goalId: run.goalId, runId: run.runId, skillName: 'deleteFlow', arguments: { id: 'flow_x' },
        principal: { type: 'user', siteId: f.SITE, userId: f.ADMIN }, origin: 'reconciler',
      });
      expect(await f.run(run.runId)).toMatchObject({ status: 'cancelled', metrics: { stopReason: 'deferred' } });
      const [goal] = await db.select().from(agentGoals).where(eq(agentGoals.id, run.goalId));
      expect(goal!.metadata).toMatchObject({ deferredStreak: 1, deferredUntil: expect.any(String) });
    });
  });
});
