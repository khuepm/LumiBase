import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, getTableColumns, sql } from 'drizzle-orm';
import { agentApprovals, agentRuns, agentToolCalls, type Database } from '@lumibase/database';
import { encodeRunCursor, runSummarySchema } from '@lumibase/contracts';
import { AgentRunReadService, type RunAccess } from '../services/agent-run-read-service';
import { contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** Reading agent goals and runs through the real guard chain (#1116), on REAL PostgreSQL. */

const ADMIN: RunAccess = { kind: 'admin' };
const AGENT = '/api/v1/agent';

describe.skipIf(!hasDbIntegrationUrl)('#1116 agent run reads — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let admin: Caller;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-run-read');
    f = contractFixture(db, '1116_read');
  });
  beforeEach(async () => {
    await f.reset();
    admin = await f.admin();
  });
  afterAll(async () => {
    if (db) await f.clean();
  });

  const get = (path: string, caller = admin) => f.request(caller, 'GET', `${AGENT}${path}`);

  it('reads one run of the site and answers 404 for any other id', async () => {
    const goal = await f.goal();
    const run = await f.run(goal, { status: 'awaiting_approval', metrics: { stopReason: 'needs_approval' }, budget: { maxToolCalls: 3 } });
    const call = { siteId: f.siteA, runId: run, toolName: 'updateItem' };
    await db.insert(agentToolCalls).values([call, call]);
    const parked = { siteId: f.siteA, runId: run, subjectType: 'tool_call', subjectId: 'x' };
    await db.insert(agentApprovals).values([parked, { ...parked, kind: 'question' }, { ...parked, status: 'approved' }]);

    const found = await get(`/runs/${run}`);
    expect(found.status).toBe(200);
    expect(runSummarySchema.parse(found.body.data)).toMatchObject({
      id: run,
      goalId: goal,
      stopReason: 'needs_approval',
      terminal: false,
      counts: { toolCalls: 2, pendingApprovals: 1, pendingQuestions: 1 },
    });
    expect(found.body.data).toMatchObject({ metrics: { stopReason: 'needs_approval' }, budget: { maxToolCalls: 3 } });

    const foreign = await f.run(await f.goal({ siteId: f.siteB }), { siteId: f.siteB });
    expect((await get(`/runs/${foreign}`, await f.admin(f.siteB))).status).toBe(200);
    const other = await get(`/runs/${foreign}`);
    expect(other).toEqual({ status: 404, body: { errors: [{ code: 'NOT_FOUND', message: 'Run not found' }] } });
    expect(await get('/runs/run_missing')).toEqual(other);
  });

  it('pages through runs that share a timestamp without losing or repeating one', async () => {
    const goal = await f.goal();
    const same = new Date('2026-01-02T03:04:05.678Z');
    for (let i = 0; i < 7; i += 1) await f.run(goal, { createdAt: same });
    for (let i = 0; i < 5; i += 1) await f.run(goal, { createdAt: new Date(same.getTime() + (i - 2) * 1000 + 1) });
    const expected = (await new AgentRunReadService(db, f.siteA).listRuns(ADMIN, { status: [], limit: 200 })).rows;
    expect(expected).toHaveLength(12);

    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const res = await get(`/runs?limit=3${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.data.map((row: { id: string }) => row.id));
      cursor = res.body.meta.nextCursor;
      pages += 1;
      // Runs that arrive while the list is read belong to the next reading.
      if (pages === 2) for (let i = 0; i < 2; i += 1) await f.run(goal, { createdAt: new Date() });
    } while (cursor && pages < 20);
    expect(pages).toBe(4);
    expect(seen).toEqual(expected.map((row) => row.id));
  });

  // @covers agent-run-contract 1.3
  it('returns each run once when new ones arrive with the timestamp of the page being read', async () => {
    const goal = await f.goal();
    const same = new Date('2026-01-02T03:04:05.678Z');
    const existing: string[] = [];
    for (let i = 0; i < 6; i += 1) existing.push(await f.run(goal, { createdAt: same }));

    const seen: string[] = [];
    let arrived = 0;
    let cursor: string | null = null;
    do {
      const res = await get(`/runs?limit=2${cursor ? `&cursor=${cursor}` : ''}`);
      expect(res.status).toBe(200);
      seen.push(...res.body.data.map((row: { id: string }) => row.id));
      cursor = res.body.meta.nextCursor;
      // One sorts before everything read so far, one after everything left.
      if (cursor && arrived < 4) {
        await f.run(goal, { id: `zzz_${arrived}`, createdAt: same });
        await f.run(goal, { id: `---_${arrived}`, createdAt: same });
        arrived += 2;
      }
    } while (cursor && seen.length < 30);
    expect(arrived).toBe(4);
    expect(new Set(seen).size, 'no run twice').toBe(seen.length);
    expect(seen.filter((id) => existing.includes(id)).sort()).toEqual([...existing].sort());
  });

  it('keeps microseconds apart that a JavaScript date cannot', async () => {
    const goal = await f.goal();
    const ids = [];
    for (const micros of ['000100', '000200', '000300']) {
      const id = await f.run(goal);
      await db.execute(sql`UPDATE lumibase_agent_runs SET created_at = ${`2026-01-02 03:04:05.${micros}`}::timestamp WHERE id = ${id}`);
      ids.unshift(id);
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res = await get(`/runs?limit=1${cursor ? `&cursor=${cursor}` : ''}`);
      seen.push(...res.body.data.map((row: { id: string }) => row.id));
      cursor = res.body.meta.nextCursor;
    } while (cursor && seen.length < 10);
    expect(seen).toEqual(ids);
  });

  it('gives one answer for every cursor the caller cannot use', async () => {
    const goal = await f.goal();
    const own = await f.run(goal);
    const foreignGoal = await f.goal({ siteId: f.siteB });
    const foreign = await f.run(foreignGoal, { siteId: f.siteB });
    expect((await get(`/runs?cursor=${encodeRunCursor(own)}`)).status).toBe(200);

    const expected = await get('/runs?cursor=%25not-a-cursor');
    expect(expected.status).toBe(400);
    expect(expected.body.errors[0].code).toBe('INVALID_CURSOR');
    for (const cursor of ['', 'e30', encodeRunCursor('run_missing'), encodeRunCursor(foreign), btoa(JSON.stringify({ v: 2, id: own }))]) {
      expect(await get(`/runs?cursor=${encodeURIComponent(cursor)}`), cursor).toEqual(expected);
    }
    for (const cursor of ['x', encodeRunCursor('goal_missing'), encodeRunCursor(foreignGoal)]) {
      expect(await get(`/goals?cursor=${cursor}`), cursor).toEqual(expected);
    }
  });

  it('filters runs and refuses unknown values', async () => {
    const goal = await f.goal();
    const other = await f.goal();
    const stale = await f.run(goal, { status: 'failed', metrics: { stopReason: 'stale_unverified' } });
    const failed = await f.run(goal, { status: 'failed', metrics: { stopReason: 'worker_error' } });
    const cancelled = await f.run(other, { status: 'cancelled' });
    const done = await f.run(other);
    const ids = async (query: string) => {
      const res = await get(`/runs?${query}`);
      expect(res.status, query).toBe(200);
      return res.body.data.map((row: { id: string }) => row.id).sort();
    };
    expect(await ids('status=failed&status=cancelled')).toEqual([stale, failed, cancelled].sort());
    expect(await ids(`goalId=${other}`)).toEqual([cancelled, done].sort());
    expect(await ids('stopReason=stale_unverified')).toEqual([stale]);
    expect(await ids(`goalId=${goal}&status=cancelled`)).toEqual([]);

    for (const query of ['limit=0', 'limit=201', 'limit=x', 'status=bogus', 'status=failed&status=bogus', 'goalId=a.b', "stopReason='"]) {
      const res = await get(`/runs?${query}`);
      expect(res.status, query).toBe(400);
      expect(res.body.errors[0].code, query).toBe('VALIDATION');
    }
  });

  it('keeps the parameterless lists as they were: raw rows, newest first, 50 runs and 100 goals', async () => {
    const goal = await f.goal();
    await db.insert(agentRuns).values(
      Array.from({ length: 55 }, (_, i) => ({ siteId: f.siteA, goalId: goal, status: 'succeeded', createdAt: new Date(1_700_000_000_000 + i) })),
    );
    const runs = await get('/runs');
    expect(runs.body.data).toHaveLength(50);
    expect(Object.keys(runs.body.data[0]).sort()).toEqual(Object.keys(getTableColumns(agentRuns)).sort());
    expect(runs.body.data[0].createdAt).toBe(new Date(1_700_000_000_054).toISOString());
    expect(runs.body.meta).toEqual({ nextCursor: expect.any(String), limit: 50 });

    for (let i = 0; i < 100; i += 1) await f.goal({ createdAt: new Date(1_600_000_000_000 + i) });
    const goals = await get('/goals');
    expect(goals.body.data).toHaveLength(100);
    expect(goals.body.data[0].id).toBe(goal);
    const rest = await get(`/goals?cursor=${goals.body.meta.nextCursor}`);
    expect(rest.body.data).toHaveLength(1);
    expect(rest.body.meta.nextCursor).toBeNull();
  });

  it('reads one goal with its latest run, and finds a goal by dispatch key', async () => {
    const goal = await f.goal({ dispatchKey: 'orch-7f3a9c21', status: 'done' });
    await f.goal({ dispatchKey: 'orch-other-1' });
    await f.goal({ siteId: f.siteB, dispatchKey: 'orch-7f3a9c21' });
    expect((await get(`/goals/${goal}`)).body.data).toMatchObject({ id: goal, latestRun: null });

    await f.run(goal, { status: 'failed', createdAt: new Date(1_700_000_000_000) });
    const latest = await f.run(goal, { createdAt: new Date(1_700_000_001_000) });
    const res = await get(`/goals/${goal}`);
    expect(res.status).toBe(200);
    expect(res.body.data.latestRun).toMatchObject({ id: latest, terminal: true });

    const found = await get('/goals?dispatchKey=orch-7f3a9c21');
    expect(found.body.data.map((row: { id: string }) => row.id)).toEqual([goal]);
    expect((await get('/goals?status=done')).body.data).toHaveLength(1);
    expect((await get('/goals?dispatchKey=short')).status).toBe(400);

    const missing = await get('/goals/goal_missing');
    expect(missing.status).toBe(404);
    expect(await get(`/goals/${goal}`, await f.admin(f.siteB))).toEqual(missing);
  });

  it('gives an agent-scoped caller its own goals and runs only', async () => {
    const reads = new AgentRunReadService(db, f.siteA);
    const mine: RunAccess = { kind: 'agent', scope: 'orchestra', apiKeyId: 'k' };
    const goal = await f.goal({ ownerAgent: 'orchestra' });
    const run = await f.run(goal);
    // Same assignee, no owner: what the harness and people create.
    const impostor = await f.goal({ assigneeAgent: 'ext:orchestra' });
    const impostorRun = await f.run(impostor, { agentName: 'ext:orchestra' });
    expect((await reads.getRun(mine, run))?.id).toBe(run);
    expect((await reads.getGoal(mine, goal))?.id).toBe(goal);
    expect(await reads.getRun(mine, impostorRun)).toBeNull();
    expect(await reads.getGoal(mine, impostor)).toBeNull();
    expect((await reads.listRuns(mine, { status: [], limit: 50 })).rows.map((r) => r.id)).toEqual([run]);
    expect((await reads.listGoals(mine, { limit: 50 })).rows.map((r) => r.id)).toEqual([goal]);
    expect(await db.select().from(agentRuns).where(eq(agentRuns.siteId, f.siteA))).toHaveLength(2);
  });
});
