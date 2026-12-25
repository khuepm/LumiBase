import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  agentApprovals,
  agentGoals,
  agentRuns,
  agentToolCalls,
  items,
  type Database,
} from '@lumibase/database';
import { encodeRunCursor, runResultV1Schema } from '@lumibase/contracts';
import { AgentRunReadService } from '../services/agent-run-read-service';
import { AgentRunService } from '../services/agent-run-service';
import { contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * What an agent-scoped API key reads and cancels (#1116): its own goals and
 * runs, and nothing it can tell apart from a missing id. Real guards, routes,
 * worker and PostgreSQL.
 */

const API = '/api/v1/agent';

describe.skipIf(!hasDbIntegrationUrl)('#1116 agent-scoped isolation — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let admin: Caller;
  let a1: Caller & { id: string };
  let a2: Caller & { id: string };
  let itemId: string;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-scoped-isolation');
    f = contractFixture(db, '1116_isolation');
  });
  beforeEach(async () => {
    await f.reset();
    const posts = await f.posts();
    itemId = posts.itemId;
    admin = await f.admin();
    [a1, a2] = [await f.key({ agentScope: 'orchestra' }), await f.key({ agentScope: 'second' })];
    for (const key of [a1, a2]) await f.attachPolicy(key.id, posts.policyId);
    await f.setFlag(true);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    if (db) await f.clean();
  });

  const get = (caller: Caller, path: string) => f.request(caller, 'GET', `${API}${path}`);
  const cancel = (caller: Caller, run: string) => f.request(caller, 'POST', `${API}/runs/${run}/cancel`);
  const task = (skillName: string, args: Record<string, unknown> = {}) => ({ skillName, arguments: { collection: 'posts', ...args } });
  async function submit(caller: Caller, work = task('listItems'), body: Record<string, unknown> = {}) {
    const res = await f.request(caller, 'POST', `${API}/goals`, { title: 'work', execution: 'async', task: work, ...body });
    expect(res.status, JSON.stringify(res.body)).toBe(202);
    return { goal: res.body.data.goal.id as string, run: res.body.data.runId as string };
  }
  const row = async (run: string) => (await db.select().from(agentRuns).where(eq(agentRuns.id, run)))[0]!;

  it('takes a goal from submission to result with one key', async () => {
    const { goal, run } = await submit(a1, task('listItems'), { dispatchKey: 'happy-path-1' });
    expect((await get(a1, `/runs/${run}`)).body.data).toMatchObject({ status: 'queued', terminal: false });
    await f.work();
    expect((await get(a1, `/runs/${run}`)).body.data).toMatchObject({ status: 'succeeded', terminal: true, counts: { toolCalls: 1 } });
    const { status, body } = await get(a1, `/runs/${run}/result`);
    expect(status).toBe(200);
    expect(runResultV1Schema.parse(body.data)).toEqual(body.data);
    expect(body.data).toMatchObject({
      complete: true,
      goal: { id: goal, dispatchKey: 'happy-path-1' },
      toolCalls: [{ toolName: 'listItems', status: 'executed', outputWithheld: null }],
      usage: { metered: { source: 'meter', modelCalls: 0 } },
    });
    expect(JSON.stringify(body.data.toolCalls[0].output)).toContain('First');
    expect((await get(a1, `/goals/${goal}`)).body.data).toMatchObject({ id: goal, latestRun: { id: run, status: 'succeeded' } });
  });

  describe('goals and runs of others', () => {
    /** Goals of another scope, of a person, and of the harness under a look-alike agent name. */
    async function foreign() {
      const second = await submit(a2);
      const person = await submit(admin);
      const lookalike = await f.goal({ assigneeAgent: 'ext:orchestra', metadata: { transient: true } });
      return [second, person, { goal: lookalike, run: await f.run(lookalike, { agentName: 'ext:orchestra', status: 'queued' }) }];
    }

    it('answer exactly like ids that do not exist', async () => {
      const others = await foreign();
      const [noRun, noResult, noGoal, noCancel] = [
        await get(a1, '/runs/missing'),
        await get(a1, '/runs/missing/result'),
        await get(a1, '/goals/missing'),
        await cancel(a1, 'missing'),
      ];
      expect([noRun.status, noResult.status, noGoal.status, noCancel.status]).toEqual([404, 404, 404, 409]);
      for (const { goal, run } of others) {
        const before = await row(run);
        expect(await get(a1, `/runs/${run}`)).toEqual(noRun);
        expect(await get(a1, `/runs/${run}/result`)).toEqual(noResult);
        expect(await get(a1, `/goals/${goal}`)).toEqual(noGoal);
        expect(await cancel(a1, run)).toEqual(noCancel);
        expect(await row(run)).toEqual(before);
        expect((await get(admin, `/runs/${run}/result`)).status).toBe(200);
      }
    });

    it('are absent from lists, filters and cursors', async () => {
      const mine = await submit(a1);
      const others = await foreign();
      expect((await get(a1, '/runs')).body.data.map((r: { id: string }) => r.id)).toEqual([mine.run]);
      expect((await get(a1, '/goals')).body.data.map((g: { id: string }) => g.id)).toEqual([mine.goal]);
      const badRun = await get(a1, `/runs?cursor=${encodeRunCursor('missing')}`);
      const badGoal = await get(a1, `/goals?cursor=${encodeRunCursor('missing')}`);
      expect(badRun).toMatchObject({ status: 400, body: { errors: [{ code: 'INVALID_CURSOR' }] } });
      for (const { goal, run } of others) {
        expect((await get(a1, `/runs?goalId=${goal}`)).body.data).toEqual([]);
        expect(await get(a1, `/runs?cursor=${encodeRunCursor(run)}`)).toEqual(badRun);
        expect(await get(a1, `/goals?cursor=${encodeRunCursor(goal)}`)).toEqual(badGoal);
      }
      expect((await get(admin, '/runs')).body.data).toHaveLength(4);
    });

    it('stay out of reach of the same scope on another site', async () => {
      const mine = await submit(a1);
      await f.setFlag(true, f.siteB);
      const twin = await f.key({ agentScope: 'orchestra', siteId: f.siteB });
      expect((await get(twin, '/runs')).body.data).toEqual([]);
      for (const path of [`/runs/${mine.run}`, `/runs/${mine.run}/result`, `/goals/${mine.goal}`]) {
        expect((await get(twin, path)).status, path).toBe(404);
      }
      expect((await cancel(twin, mine.run)).status).toBe(409);
      expect((await row(mine.run)).status).toBe('queued');
      expect((await get({ ...a1, siteId: f.siteB }, '/runs')).status).toBe(401);
    });
  });

  describe('cancel', () => {
    it('stops a run of its own, and says who did', async () => {
      const { run } = await submit(a1);
      const res = await cancel(a1, run);
      expect(res).toMatchObject({ status: 200, body: { data: { id: run, status: 'cancelled', stopReason: 'cancelled_by_agent', terminal: true } } });
      expect(res.body.data).not.toHaveProperty('metrics');
      await f.work();
      expect(await row(run)).toMatchObject({ status: 'cancelled', metrics: { stopReason: 'cancelled_by_agent' } });
      expect((await cancel(a1, run)).status).toBe(409);
      // An administrator's cancel is unchanged, raw row included.
      const other = await submit(a1);
      expect((await cancel(admin, other.run)).body.data).toMatchObject({ status: 'cancelled', metrics: { stopReason: 'cancelled_by_user' } });
    });

    it('checks the owner in the write itself', async () => {
      const { goal, run } = await submit(a1);
      const service = new AgentRunService(db, f.siteA);
      const read = service.getRun.bind(service);
      vi.spyOn(service, 'getRun').mockImplementation(async (id) => {
        const found = await read(id);
        await db.update(agentGoals).set({ ownerAgent: 'second' }).where(eq(agentGoals.id, goal));
        return found;
      });
      expect(await service.cancelRun(run, 'x', { kind: 'agent', scope: 'orchestra', apiKeyId: a1.id })).toBeNull();
      expect((await row(run)).status).toBe('queued');
    });
  });

  describe('what a result shows', () => {
    it('withholds content of a run an administrator retried', async () => {
      const { goal, run } = await submit(a1);
      await cancel(a1, run);
      const retry = await f.request(admin, 'POST', `${API}/runs/${run}/retry`);
      expect(retry.status, JSON.stringify(retry.body)).toBeLessThan(300);
      await f.work();
      const latest = (await get(a1, `/goals/${goal}`)).body.data.latestRun;
      expect(latest).toMatchObject({ retryOfRunId: run, status: 'succeeded' });
      // Positive control: the retry did read what the key may not.
      expect(JSON.stringify((await get(admin, `/runs/${latest.id}/result`)).body)).toContain('First');
      expect(JSON.stringify(await db.select().from(agentToolCalls).where(eq(agentToolCalls.runId, latest.id)))).toContain('hidden-');
      const { body } = await get(a1, `/runs/${latest.id}/result`);
      expect(body.data.toolCalls).toMatchObject([
        { toolName: 'listItems', status: 'executed', input: null, output: null, outputWithheld: 'executed_by_other_principal' },
      ]);
      expect(body.data.usage.metered).not.toBeNull();
      expect(JSON.stringify(body)).not.toMatch(/hidden-|First/);
      // Only a person decides that repeating a side effect is safe.
      expect((await f.request(a1, 'POST', `${API}/runs/${run}/retry`)).status).toBe(403);
    });

    it('shows an approved core call to the key that asked for it', async () => {
      await db.update(items).set({ status: 'published' }).where(eq(items.id, itemId));
      const { run } = await submit(a1, task('updateItem', { id: itemId, data: { title: 'Second' } }));
      await f.work();
      const pending = (await get(a1, `/runs/${run}/result`)).body.data;
      expect(pending).toMatchObject({ complete: false, run: { status: 'awaiting_approval' } });
      const decided = await f.request(admin, 'POST', `${API}/approvals/${pending.approvals[0].id}/decide`, { decision: 'approved' });
      expect(decided.status, JSON.stringify(decided.body)).toBe(200);
      const { data } = (await get(a1, `/runs/${run}/result`)).body;
      const { id: approvalId } = pending.approvals[0];
      expect(data).toMatchObject({
        complete: true,
        toolCalls: [
          { toolName: 'updateItem', status: 'pending_approval', approvalId },
          { toolName: 'updateItem', status: 'executed', approvalId, outputWithheld: null },
        ],
      });
      expect(JSON.stringify(data.toolCalls[1].output)).toContain('Second');
      // Written by the key, answered like a read by the key: hidden fields stay hidden.
      expect(JSON.stringify(data)).not.toContain('hidden-');
      expect((await db.select().from(items).where(eq(items.id, itemId)))[0]!.data).toMatchObject({ title: 'Second' });
    });

    it('withholds an approved call of a tool Core does not define', async () => {
      const goal = await f.goal({ ownerAgent: 'orchestra' });
      const run = await f.run(goal, { principalAgentScope: 'orchestra' });
      const call = { siteId: f.siteA, runId: run, status: 'executed', input: { q: 1 }, output: { canary: 'CANARY' } };
      const [approval] = await db
        .insert(agentApprovals)
        .values({ siteId: f.siteA, runId: run, subjectType: 'tool_call', subjectId: 'x', status: 'approved' })
        .returning();
      await db.insert(agentToolCalls).values([
        { ...call, toolName: 'ext_vendor_lookup', approvalId: approval!.id, createdAt: new Date(1) },
        { ...call, toolName: 'toString', approvalId: approval!.id, createdAt: new Date(2) },
        { ...call, toolName: 'deleteItem', approvalId: approval!.id, createdAt: new Date(3) },
        { ...call, toolName: 'ext_vendor_lookup', createdAt: new Date(4) },
      ]);
      const { toolCalls } = (await get(a1, `/runs/${run}/result`)).body.data;
      expect(toolCalls.map((c: { outputWithheld: string | null }) => c.outputWithheld)).toEqual([
        'approved_non_core_tool',
        'approved_non_core_tool',
        null,
        null,
      ]);
      expect(toolCalls.slice(0, 2)).toMatchObject([{ input: null, output: null }, { input: null, output: null }]);
      expect(toolCalls[2].output).toEqual({ canary: 'CANARY' });
      const all = (await get(admin, `/runs/${run}/result`)).body.data.toolCalls;
      expect(all.every((c: { outputWithheld: string | null }) => c.outputWithheld === null)).toBe(true);
    });

    it('keeps bookkeeping about people and rights to administrators', async () => {
      const parked = await submit(a1, task('deleteItem', { id: itemId }));
      await f.work();
      expect(await row(parked.run)).toMatchObject({ status: 'awaiting_approval' });
      await db.update(agentApprovals).set({ decisionReason: 'CANARY', decidedBy: f.adminId }).where(eq(agentApprovals.runId, parked.run));
      const answers = [
        await get(a1, '/runs'),
        await get(a1, '/goals'),
        await get(a1, `/runs/${parked.run}`),
        await get(a1, `/runs/${parked.run}/result`),
        await get(a1, `/goals/${parked.goal}`),
        await cancel(a1, parked.run),
      ];
      expect(answers[3]!.body.data).toMatchObject({ complete: false, approvals: [{ kind: 'approval', status: 'pending' }] });
      for (const { status, body } of answers) {
        expect(status).toBe(200);
        expect(JSON.stringify(body)).not.toMatch(
          /CANARY|decisionReason|decidedBy|requestedBy|"metrics"|"budget"|"metadata"|createdBy|ownerAgent|principalAgentScope|assigneeAgent|lease/i,
        );
        expect(JSON.stringify(body)).not.toContain(f.adminId);
      }
      expect(await db.$count(items, and(eq(items.id, itemId), eq(items.siteId, f.siteA)))).toBe(1);
    });
  });

  it('keeps its runs readable across switching the flag off and on', async () => {
    const { goal, run } = await submit(a1);
    await f.work();
    const first = await get(a1, `/runs/${run}/result`);
    expect(first.status).toBe(200);
    await f.setFlag(false);
    for (const path of ['/goals', `/goals/${goal}`, '/runs', `/runs/${run}`, `/runs/${run}/result`]) {
      expect((await get(a1, path)).status, path).toBe(403);
    }
    expect((await cancel(a1, run)).status).toBe(403);
    expect((await f.request(a1, 'POST', `${API}/goals`, { title: 'x' })).status).toBe(403);
    expect((await get(admin, `/runs/${run}/result`)).body.data.toolCalls).toEqual(first.body.data.toolCalls);
    await f.setFlag(true);
    expect(await get(a1, `/runs/${run}/result`)).toEqual(first);
  });

  it('a new key of the same scope takes over the history', async () => {
    const { run } = await submit(a1);
    const successor = await f.key({ agentScope: 'orchestra' });
    expect((await get(successor, `/runs/${run}`)).status).toBe(200);
  });

  it('reads the owner on every statement of the service', async () => {
    const { goal, run } = await submit(a2);
    const reads = new AgentRunReadService(db, f.siteA);
    const access = { kind: 'agent', scope: 'orchestra', apiKeyId: a1.id } as const;
    expect(await reads.getRun(access, run)).toBeNull();
    expect(await reads.getGoal(access, goal)).toBeNull();
    expect(await reads.runResult(access, run)).toBeNull();
  });
});
