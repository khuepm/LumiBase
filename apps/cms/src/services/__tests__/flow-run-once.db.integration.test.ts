import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { flowRuns, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { dropSites, insertFlow, resetSites } from '../../__tests__/helpers/flows-db';
import { claimPendingRun, createPendingRun, persistAiChatOutcome, persistRunOutcome, processFlowRunJob } from '../flow-run-service';
import { registerHandler } from '../flow-service';

/**
 * A run executes at most once and its recorded outcome is final (B166), on
 * real Postgres: the guard is a conditional UPDATE a fake database cannot run.
 */

const SITES = ['site_fro_a', 'site_fro_b'];
const A = SITES[0]!;
const B = SITES[1]!;

let calls = 0;
registerHandler('test:run-once', async () => {
  calls += 1;
  await new Promise((resolve) => setTimeout(resolve, 20));
  return { calls };
});
const GRAPH = { entry: 'n1', nodes: [{ id: 'n1', key: 'test:run-once' }] };

describe.skipIf(!hasDbIntegrationUrl)('flow runs execute once — DB integration', () => {
  let db: Database;
  beforeAll(async () => {
    db = await connectDbIntegration('flow-run-once');
  });
  afterAll(() => dropSites(db, SITES));
  beforeEach(async () => {
    calls = 0;
    await resetSites(db, SITES);
  });

  const load = async (id: string) => (await db.select().from(flowRuns).where(eq(flowRuns.id, id)))[0]!;
  const pending = async () => {
    const flow = await insertFlow(db, A, { graph: GRAPH });
    const run = await createPendingRun(db, { siteId: A, flowId: flow.id, input: {} });
    return { runId: run.id, job: { kind: 'flow' as const, siteId: A, runId: run.id, flowId: flow.id, input: {} } };
  };

  it('a redelivered flow:run job neither runs the graph again nor touches the run', async () => {
    const { runId, job } = await pending();
    await processFlowRunJob(db, job);
    const first = await load(runId);
    expect(first.status).toBe('success');
    await processFlowRunJob(db, job);
    expect(calls).toBe(1);
    expect(await load(runId)).toEqual(first);
  });

  it('a job redelivered while the first delivery is still running is dropped', async () => {
    const { runId, job } = await pending();
    expect(await claimPendingRun(db, runId, A)).toBe(true);
    await processFlowRunJob(db, job);
    expect(calls).toBe(0);
    expect((await load(runId)).status).toBe('running');
  });

  it('two consumers racing for one run execute it once', async () => {
    const { runId, job } = await pending();
    await Promise.all(Array.from({ length: 5 }, () => processFlowRunJob(db, job)));
    expect(calls).toBe(1);
    expect((await load(runId)).status).toBe('success');
  });

  it('an outcome never overwrites a run that has ended', async () => {
    const { runId } = await pending();
    await claimPendingRun(db, runId, A);
    await persistRunOutcome(db, runId, A, { status: 'error', steps: { n1: { error: 'x' } }, error: 'x' });
    const ended = await load(runId);
    await persistRunOutcome(db, runId, A, { status: 'success', steps: {} });
    await persistAiChatOutcome(db, runId, A, { late: true }, 'success');
    expect(await load(runId)).toEqual(ended);
  });

  it('claim and outcome are scoped by site', async () => {
    const { runId } = await pending();
    expect(await claimPendingRun(db, runId, B)).toBe(false);
    expect((await load(runId)).status).toBe('pending');
    await claimPendingRun(db, runId, A);
    await persistRunOutcome(db, runId, B, { status: 'success', steps: {} });
    expect((await load(runId)).status).toBe('running');
  });

  it('a redelivered ai:chat job does not run again', async () => {
    const run = await createPendingRun(db, { siteId: A, runType: 'ai_chat', input: {} });
    await claimPendingRun(db, run.id, A);
    await persistAiChatOutcome(db, run.id, A, { status: 'done' }, 'success');
    const ended = await load(run.id);
    await processFlowRunJob(db, { kind: 'ai_chat', siteId: A, runId: run.id, conversationId: 'c1', message: 'hi', userCapabilities: [], userId: null });
    expect(await load(run.id)).toEqual(ended);
  });
});
