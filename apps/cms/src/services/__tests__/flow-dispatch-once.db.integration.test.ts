import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { FORM_SUBMISSION_EVENT } from '@lumibase/contracts/schemas';
import { flowRuns, flows, type Database } from '@lumibase/database';
import { MemoryCacheProvider, type QueueProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { dropSites, insertFlow, resetSites } from '../../__tests__/helpers/flows-db';
import { dispatchedRunId, dispatchFormEvent, dispatchItemEvent, processFlowEventJob, type FlowEventJob } from '../flow-dispatch';
import { flowRunLeaseMs, sweepInterruptedFlowRuns } from '../flow-run-service';
import { runDueScheduledFlows } from '../flow-scheduler';
import { registerHandler } from '../flow-service';

/**
 * Event and schedule jobs run once per dispatch, and runs a dead worker left
 * behind are closed (B166), on real Postgres.
 */

const SITES = ['site_fdo_a', 'site_fdo_b'];
const A = SITES[0]!;
const B = SITES[1]!;

let calls = 0;
registerHandler('test:dispatch-once', async () => {
  calls += 1;
  return { calls };
});
const GRAPH = { entry: 'n1', nodes: [{ id: 'n1', key: 'test:dispatch-once' }] };
const EVENT = { collection: 'posts', action: 'create' as const, itemId: 'i1', payload: {} };

function fakeQueue() {
  const jobs: Array<{ name: string; data: FlowEventJob }> = [];
  const queue = {
    enqueue: vi.fn(async (_queue: string, name: string, data: FlowEventJob) => {
      jobs.push({ name, data });
      return 'job';
    }),
    process: vi.fn(),
    getStatus: vi.fn(),
  };
  return { jobs, enqueue: queue.enqueue, queue: queue as unknown as QueueProvider };
}

describe.skipIf(!hasDbIntegrationUrl)('dispatched flow runs — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('flow-dispatch-once');
  });
  afterAll(() => dropSites(db, SITES));
  beforeEach(async () => {
    calls = 0;
    await resetSites(db, SITES);
  });

  const runsOf = (flowId: string) => db.select().from(flowRuns).where(eq(flowRuns.flowId, flowId));
  const extras = (env?: Record<string, string>, queue?: QueueProvider) => ({
    cache: new MemoryCacheProvider(),
    ...(env ? { processEnv: env } : {}),
    ...(queue ? { queue } : {}),
  });

  it('a redelivered event job runs once and leaves the recorded run alone', async () => {
    const flow = await insertFlow(db, A, { graph: GRAPH, triggerType: 'event' });
    const { queue, jobs } = fakeQueue();
    await dispatchItemEvent({ db, siteId: A, queue }, EVENT);
    expect(jobs).toHaveLength(1);
    await processFlowEventJob(db, jobs[0]!.data, undefined, extras());
    const [first] = await runsOf(flow.id);
    await processFlowEventJob(db, jobs[0]!.data, undefined, extras());
    expect(calls).toBe(1);
    expect(await runsOf(flow.id)).toEqual([first]);
    expect(first!.status).toBe('success');
  });

  it('concurrent deliveries of one job run it once', async () => {
    const flow = await insertFlow(db, A, { graph: GRAPH, triggerType: 'event' });
    const job = { siteId: A, flowId: flow.id, event: EVENT, dispatchId: 'd1' };
    await Promise.all(Array.from({ length: 5 }, () => processFlowEventJob(db, job, undefined, extras())));
    expect(calls).toBe(1);
    expect(await runsOf(flow.id)).toHaveLength(1);
  });

  it('two dispatches are two runs, and a job from before the upgrade still runs', async () => {
    const flow = await insertFlow(db, A, { graph: GRAPH, triggerType: 'event' });
    const job = { siteId: A, flowId: flow.id, event: EVENT };
    await processFlowEventJob(db, { ...job, dispatchId: 'd1' }, undefined, extras());
    await processFlowEventJob(db, { ...job, dispatchId: 'd2' }, undefined, extras());
    await processFlowEventJob(db, job, undefined, extras());
    expect(calls).toBe(3);
  });

  it('a redelivery takes nothing from the run cap', async () => {
    const flow = await insertFlow(db, A, { graph: GRAPH, triggerType: 'event' });
    const job = { siteId: A, flowId: flow.id, event: EVENT, dispatchId: 'd1' };
    const shared = extras({ FLOW_RUNS_PER_MINUTE: '2', FLOW_RUN_MAX_DEFERRALS: '0' });
    for (let i = 0; i < 4; i++) await processFlowEventJob(db, job, undefined, shared);
    await processFlowEventJob(db, { ...job, dispatchId: 'd2' }, undefined, shared);
    expect((await runsOf(flow.id)).map((r) => r.status)).toEqual(['success', 'success']);
  });

  it('a deferred job keeps its identity and runs once', async () => {
    const flow = await insertFlow(db, A, { graph: GRAPH, triggerType: 'event' });
    const { queue, jobs } = fakeQueue();
    const capped = extras({ FLOW_RUNS_PER_MINUTE: '1' }, queue);
    await processFlowEventJob(db, { siteId: A, flowId: flow.id, event: EVENT, dispatchId: 'd1' }, undefined, capped);
    await processFlowEventJob(db, { siteId: A, flowId: flow.id, event: EVENT, dispatchId: 'd2' }, undefined, capped);
    expect(jobs.map((j) => j.data)).toEqual([expect.objectContaining({ dispatchId: 'd2', deferrals: 1 })]);
    await processFlowEventJob(db, jobs[0]!.data, undefined, extras());
    await processFlowEventJob(db, jobs[0]!.data, undefined, extras());
    expect(calls).toBe(2);
  });

  describe('form answers', () => {
    const answer = (submissionId: string) => ({
      type: FORM_SUBMISSION_EVENT as typeof FORM_SUBMISSION_EVENT, submissionId, submittedAt: '2026-12-25T00:00:00.000Z', form: { id: 'f', key: 'contact', name: 'Contact' }, data: {},
    });
    const listener = () => insertFlow(db, A, { graph: GRAPH, triggerType: 'event', triggerOptions: { formSubmission: ['contact'] } });

    it('a redelivered job runs its flow once; another answer is another run', async () => {
      const flow = await listener();
      const { queue, jobs } = fakeQueue();
      await dispatchFormEvent({ db, siteId: A, queue }, answer('s1'));
      for (let i = 0; i < 2; i++) await processFlowEventJob(db, jobs[0]!.data, undefined, extras());
      expect(calls).toBe(1);
      expect(await runsOf(flow.id)).toHaveLength(1);
      await dispatchFormEvent({ db, siteId: A, queue }, answer('s2'));
      await processFlowEventJob(db, jobs[1]!.data, undefined, extras());
      expect(calls).toBe(2);
    });

    it('routing an answer again after one enqueue failed runs each flow once', async () => {
      await listener();
      await listener();
      const { queue, jobs, enqueue } = fakeQueue();
      enqueue.mockImplementationOnce(async () => {
        throw new Error('queue down');
      });
      await expect(dispatchFormEvent({ db, siteId: A, queue }, answer('s1'))).rejects.toThrow('queue down');
      await dispatchFormEvent({ db, siteId: A, queue }, answer('s1'));
      expect(jobs).toHaveLength(3);
      for (const job of jobs) await processFlowEventJob(db, job.data, undefined, extras());
      expect(calls).toBe(2);
    });
  });

  it('the run id is separate per site, flow and dispatch', async () => {
    const ids = await Promise.all([
      dispatchedRunId(A, 'f1', 'd1'), dispatchedRunId(B, 'f1', 'd1'), dispatchedRunId(A, 'f2', 'd1'), dispatchedRunId(A, 'f1', 'd2'),
    ]);
    expect(new Set(ids).size).toBe(4);
    for (const id of ids) expect(id).toMatch(/^[A-Za-z0-9_-]{21}$/);
  });

  it('a schedule slot enqueued twice runs once, and a tick is not an edit of the flow', async () => {
    const due = new Date(Date.now() - 60_000);
    const flow = await insertFlow(db, A, {
      graph: GRAPH, triggerType: 'schedule', triggerOptions: { cron: '* * * * *' }, nextRunAt: due,
    });
    const { queue, jobs, enqueue } = fakeQueue();
    const scope = { include: [A] };
    // The enqueue arrived but its answer did not: the slot is given back.
    enqueue.mockImplementationOnce(async (_q, name, data) => {
      jobs.push({ name, data });
      throw new Error('timeout after the job was stored');
    });
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    await runDueScheduledFlows({ db, queue, scope });
    await runDueScheduledFlows({ db, queue, scope });
    log.mockRestore();
    expect(jobs).toHaveLength(2);
    for (const job of jobs) await processFlowEventJob(db, job.data, undefined, extras());
    expect(calls).toBe(1);
    const [after] = await db.select().from(flows).where(eq(flows.id, flow.id));
    expect(after!.nextRunAt!.getTime()).toBeGreaterThan(due.getTime());
    expect(after!.updatedAt).toEqual(flow.updatedAt);
  });

  describe('interrupted runs', () => {
    const old = () => new Date(Date.now() - flowRunLeaseMs() - 60_000);
    const insertRun = async (siteId: string, values: Partial<typeof flowRuns.$inferInsert>) =>
      (await db.insert(flowRuns).values({ siteId, status: 'running', startedAt: old(), ...values }).returning())[0]!;
    const load = async (id: string) => (await db.select().from(flowRuns).where(eq(flowRuns.id, id)))[0]!;

    it('closes runs past their lease, flow and AI chat, and only those', async () => {
      const dead = await insertRun(A, {});
      const chat = await insertRun(A, { runType: 'ai_chat' });
      const noStart = await insertRun(A, { startedAt: null, createdAt: old() });
      const kept = [
        await insertRun(A, { startedAt: new Date() }),
        await insertRun(A, { status: 'pending' }),
        await insertRun(A, { status: 'success' }),
        await insertRun(B, {}),
      ];
      expect(await sweepInterruptedFlowRuns({ db, scope: { include: [A] } })).toBe(3);
      for (const run of [dead, chat, noStart]) {
        const row = await load(run.id);
        expect(row.status).toBe('error');
        expect(row.error).toMatch(/^FLOW_RUN_INTERRUPTED/);
        expect(row.finishedAt).toBeInstanceOf(Date);
      }
      for (const run of kept) expect(await load(run.id)).toEqual(run);
    });

    it('waits longer when the run budget is raised', async () => {
      await insertRun(A, {});
      expect(await sweepInterruptedFlowRuns({ db, env: { FLOW_RUN_MAX_ACTIVE_MS: '3600000' }, scope: { include: [A] } })).toBe(0);
    });
  });
});
