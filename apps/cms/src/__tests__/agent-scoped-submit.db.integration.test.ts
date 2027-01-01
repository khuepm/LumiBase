import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import {
  agentApprovals,
  agentAutonomyGrants,
  agentGoals,
  agentRuns,
  agentToolCalls,
  apiKeys,
  items,
  policies,
  type Database,
} from '@lumibase/database';
import { EffectiveCapabilityService } from '../services/effective-capability-service';
import { KillSwitchService } from '../services/kill-switch-service';
import { contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** Submitting goals: agent-scoped keys and dispatch keys (#1116), on REAL PostgreSQL with the real worker. */

const GOALS = '/api/v1/agent/goals';

describe.skipIf(!hasDbIntegrationUrl)('#1116 goal submission — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let scoped: Caller & { id: string };
  let admin: Caller;
  let itemId: string;
  let policyId: string;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-scoped-submit');
    f = contractFixture(db, '1116_submit');
  });
  beforeEach(async () => {
    await f.reset();
    ({ itemId, policyId } = await f.posts());
    admin = await f.admin();
    scoped = await newKey('orchestra');
    await f.setFlag(true);
  });
  afterAll(async () => {
    if (db) await f.clean();
  });

  async function newKey(agentScope: string) {
    const key = await f.key({ agentScope });
    await f.attachPolicy(key.id, policyId);
    return key;
  }
  const list = { skillName: 'listItems', arguments: { collection: 'posts' } };
  const submit = (caller: Caller, body: Record<string, unknown> = {}) =>
    f.request(caller, 'POST', GOALS, { title: 'Read the posts', execution: 'async', task: list, ...body });
  const goals = () => db.select().from(agentGoals).where(eq(agentGoals.siteId, f.siteA));
  const runs = () => db.select().from(agentRuns).where(eq(agentRuns.siteId, f.siteA));
  const calls = () => db.select().from(agentToolCalls).where(eq(agentToolCalls.siteId, f.siteA));

  it('records the scope as owner and never the names the body asks for', async () => {
    const res = await submit(scoped, { assigneeAgent: 'lumibase-copilot', source: 'user', ownerAgent: 'other', principalAgentScope: 'other' });
    expect(res.status).toBe(202);
    expect(await goals()).toMatchObject([{ assigneeAgent: 'ext:orchestra', source: 'api', ownerAgent: 'orchestra', createdBy: null }]);
    expect(await runs()).toMatchObject([{ id: res.body.data.runId, agentName: 'ext:orchestra', principalAgentScope: 'orchestra', status: 'queued' }]);
    // The answer carries nothing the key may not read back.
    expect(Object.keys(res.body.data.goal).sort()).toEqual(
      ['createdAt', 'description', 'dispatchKey', 'id', 'priority', 'status', 'successCriteria', 'title', 'updatedAt'],
    );
  });

  it('runs to the end under the key’s own rights', async () => {
    await submit(scoped);
    await f.work();
    expect(await runs()).toMatchObject([{ status: 'succeeded', error: null }]);
    const output = JSON.stringify((await calls()).map((call) => call.output));
    expect(output).toContain('First');
    expect(output).not.toContain('hidden-');
  });

  it('accepts async goals only', async () => {
    for (const body of [{ execution: 'sync' }, { execution: undefined }]) {
      expect(await submit(scoped, body)).toMatchObject({ status: 400, body: { errors: [{ code: 'AGENT_SCOPE_ASYNC_ONLY' }] } });
    }
    expect(await goals()).toEqual([]);
  });

  it('lets a scoped key tighten its budget but not loosen the brakes', async () => {
    for (const budget of [{ maxPublishesPerHour: 9999 }, { vetoWindowMs: 60_000 }, { maxToolCalls: 1, other: 1 }]) {
      expect(await submit(scoped, { budget })).toMatchObject({ status: 400, body: { errors: [{ code: 'VALIDATION', path: ['budget'] }] } });
    }
    expect(await goals()).toEqual([]);
    expect((await submit(scoped, { budget: { maxToolCalls: 5, maxWritesPerMinute: 2, timeoutMs: 1000 } })).status).toBe(202);
    // Nothing changes for an administrator.
    expect((await submit(admin, { budget: { maxPublishesPerHour: 9 } })).status).toBe(202);
  });

  it('does not inherit the autonomy an agent role of the same name has earned', async () => {
    const remove = { task: { skillName: 'deleteItem', arguments: { collection: 'posts', id: itemId } } };
    const grant = { siteId: f.siteA, agentRole: 'orchestra', level: 4 };
    await db.insert(agentAutonomyGrants).values(
      ['deleteItem', 'items:delete', 'items:write'].map((capability) => ({ ...grant, capability })),
    );
    await submit(scoped, remove);
    await f.work();
    expect(await runs()).toMatchObject([{ status: 'awaiting_approval' }]);
    expect(await db.select().from(agentApprovals).where(eq(agentApprovals.siteId, f.siteA))).toMatchObject([{ status: 'pending' }]);
    expect(await db.$count(items, and(eq(items.id, itemId), eq(items.siteId, f.siteA)))).toBe(1);
    // Positive control: the grant is one that does execute, for the name that holds it.
    await submit(admin, { ...remove, assigneeAgent: 'orchestra' });
    await f.work();
    expect((await runs()).find((run) => run.agentName === 'orchestra')).toMatchObject({ status: 'succeeded' });
  });

  it('cannot create an API key', async () => {
    const before = await db.$count(apiKeys, eq(apiKeys.siteId, f.siteA));
    await submit(scoped, { task: { skillName: 'createApiKey', arguments: { name: 'mine' } } });
    await f.work();
    expect(await runs()).toMatchObject([{ status: 'failed' }]);
    expect(await calls()).toMatchObject([{ status: 'denied' }]);
    expect(await db.$count(apiKeys, eq(apiKeys.siteId, f.siteA))).toBe(before);
  });

  describe('between submission and execution', () => {
    const makeAdmin = async () => {
      const id = `pol_admin_${f.siteA}`;
      await db.insert(policies).values({ id, siteId: f.siteA, name: id, key: id, adminAccess: true, appAccess: true });
      await f.attachPolicy(scoped.id, id);
      await f.permissionsChanged();
    };

    it('a key that became an administrator runs nothing', async () => {
      await submit(scoped);
      await makeAdmin();
      await f.work();
      expect(await runs()).toMatchObject([
        { status: 'failed', metrics: { stopReason: 'capabilities_denied', code: 'AGENT_SCOPE_ADMIN_FORBIDDEN' } },
      ]);
      expect(await calls()).toEqual([]);
    });

    it('nor does it on any other path that resolves the key', async () => {
      const service = new EffectiveCapabilityService({ db, siteId: f.siteA });
      const ref = { type: 'api_key', siteId: f.siteA, apiKeyId: scoped.id } as const;
      expect(await service.resolve(ref)).toMatchObject({ allowed: true });
      await makeAdmin();
      expect(await service.resolve(ref)).toMatchObject({ allowed: false, code: 'AGENT_SCOPE_ADMIN_FORBIDDEN', capabilities: [] });
      // An ordinary key with the same policy is unchanged.
      const plain = await f.key();
      await f.attachPolicy(plain.id, `pol_admin_${f.siteA}`);
      expect(await service.resolve({ ...ref, apiKeyId: plain.id })).toMatchObject({ allowed: true });
    });

    it('a revoked key runs nothing', async () => {
      await submit(scoped);
      await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, scoped.id));
      await f.work();
      expect(await runs()).toMatchObject([{ status: 'failed', metrics: { stopReason: 'capabilities_denied', code: 'API_KEY_REVOKED' } }]);
      expect(await calls()).toEqual([]);
    });
  });

  describe('dispatch key', () => {
    const dispatchKey = 'orch-7f3a9c21';

    it('returns the first goal again, whatever its run has done since', async () => {
      const first = await submit(scoped, { dispatchKey });
      expect(first).toMatchObject({ status: 202, body: { data: { goal: { dispatchKey } } } });
      const again = await submit(scoped, { dispatchKey });
      expect(again).toMatchObject({ status: 200, body: { data: { ...first.body.data, stopReason: null, replayed: true } } });
      expect(f.jobs).toHaveLength(1);
      await f.work();
      expect((await submit(scoped, { dispatchKey })).body.data).toMatchObject({ runId: first.body.data.runId, status: 'succeeded' });
      expect(await goals()).toHaveLength(1);
      expect(await runs()).toHaveLength(1);
      expect(f.jobs).toEqual([]);
    });

    it('ignores the order of keys but refuses any other difference', async () => {
      const task = { skillName: 'updateItem', arguments: { collection: 'posts', id: itemId, data: { title: 'x', password: 'one' } } };
      await submit(scoped, { dispatchKey, task });
      const reordered = { arguments: { data: { password: 'one', title: 'x' }, id: itemId, collection: 'posts' }, skillName: 'updateItem' };
      expect((await submit(scoped, { dispatchKey, task: reordered })).status).toBe(200);
      const secret = { ...task, arguments: { ...task.arguments, data: { title: 'x', password: 'two' } } };
      for (const change of [{ task: secret }, { title: 'Other' }, { description: 'why' }, { priority: 'high' }, { budget: { maxToolCalls: 1 } }]) {
        expect(await submit(scoped, { dispatchKey, task, ...change }), JSON.stringify(change)).toMatchObject({
          status: 409,
          body: { errors: [{ code: 'DISPATCH_KEY_CONFLICT' }] },
        });
      }
      expect(await goals()).toHaveLength(1);
      expect(f.jobs).toHaveLength(1);
    });

    it('survives a race with one goal, one run and one job', async () => {
      const answers = await Promise.all(Array.from({ length: 10 }, () => submit(scoped, { dispatchKey })));
      expect(answers.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 200, 200, 200, 200, 200, 202]);
      expect(new Set(answers.map((res) => res.body.data.runId)).size).toBe(1);
      expect(await goals()).toHaveLength(1);
      expect(await runs()).toHaveLength(1);
      expect(f.jobs).toHaveLength(1);
    });

    it('does the same for an administrator, sync goals included', async () => {
      const answers = await Promise.all(Array.from({ length: 5 }, () => submit(admin, { dispatchKey })));
      expect(answers.filter((res) => res.status === 202)).toHaveLength(1);
      expect(new Set(answers.map((res) => res.body.data.runId)).size).toBe(1);
      const sync = { execution: 'sync', task: undefined, dispatchKey: 'sync-goal-1' };
      const notes = await Promise.all(Array.from({ length: 5 }, () => submit(admin, sync)));
      expect(notes.map((res) => res.status).sort()).toEqual([200, 200, 200, 200, 201]);
      expect(new Set(notes.map((res) => res.body.data.id)).size).toBe(1);
      expect(await goals()).toHaveLength(2);
    });

    it('belongs to the owner that used it', async () => {
      const other = await newKey('second');
      const ids = [];
      for (const caller of [scoped, other, admin]) {
        const res = await submit(caller, { dispatchKey });
        expect(res.status).toBe(202);
        ids.push(res.body.data.goal.id);
      }
      expect(new Set(ids).size).toBe(3);
      for (const [index, caller] of [scoped, other, admin].entries()) {
        expect((await submit(caller, { dispatchKey })).body.data.goal.id).toBe(ids[index]);
        // Another request under a key only the others have used is not a conflict.
        expect((await submit(caller, { dispatchKey, title: 'Other' })).status).toBe(409);
      }
    });

    it('means nothing on another site, even for the same scope', async () => {
      const { policyId: onB } = await f.posts(f.siteB);
      await f.setFlag(true, f.siteB);
      const twin = await f.key({ agentScope: 'orchestra', siteId: f.siteB });
      await f.attachPolicy(twin.id, onB, f.siteB);
      const first = await submit(scoped, { dispatchKey });
      const second = await submit(twin, { dispatchKey });
      expect([first.status, second.status]).toEqual([202, 202]);
      expect((await submit(twin, { dispatchKey })).body.data).toMatchObject({ runId: second.body.data.runId, replayed: true });
      expect(await goals()).toHaveLength(1);
    });

    it('never returns the fingerprint', async () => {
      const first = await submit(admin, { dispatchKey });
      const answers = [
        first,
        await submit(admin, { dispatchKey }),
        await f.request(admin, 'GET', GOALS),
        await f.request(admin, 'GET', `${GOALS}/${first.body.data.goal.id}`),
      ];
      const [row] = await goals();
      expect(row!.metadata).toHaveProperty('dispatchFingerprint');
      for (const { status, body } of answers) {
        expect(status).toBeLessThan(300);
        expect(JSON.stringify(body)).not.toContain((row!.metadata as { dispatchFingerprint: string }).dispatchFingerprint);
        expect(JSON.stringify(body)).toContain('asyncTask');
      }
    });

    it('reports a submission that never reached the queue', async () => {
      f.breakQueue();
      expect(await submit(scoped, { dispatchKey })).toMatchObject({
        status: 503,
        body: { errors: [{ code: 'ENQUEUE_FAILED', message: expect.stringContaining('new dispatchKey') }] },
      });
      expect((await submit(scoped, { dispatchKey })).body.data).toMatchObject({ status: 'failed', stopReason: 'enqueue_failed', replayed: true });
      expect(f.jobs).toEqual([]);
    });

    it.each(['short', 'has space 1', 'a'.repeat(129), 'slash/slash', 'a'.repeat(7), 'nonascii-é1', 'line-end-1\n', ''])('refuses the malformed key %j', async (bad) => {
      expect((await submit(scoped, { dispatchKey: bad })).status).toBe(400);
      expect(await goals()).toEqual([]);
    });

    // @covers agent-run-contract 5.1
    it.each([
      ['8 characters', 'a'.repeat(8)],
      ['128 characters', 'a'.repeat(128)],
      ['every kind of character it may have', 'Az09._:-'],
    ])('accepts a key of %s and replays it', async (_what, key) => {
      const first = await submit(scoped, { dispatchKey: key });
      expect(first).toMatchObject({ status: 202, body: { data: { goal: { dispatchKey: key } } } });
      expect(await submit(scoped, { dispatchKey: key })).toMatchObject({ status: 200, body: { data: { runId: first.body.data.runId, replayed: true } } });
      expect(await goals()).toHaveLength(1);
    });
  });

  describe('limits', () => {
    const fill = async (n: number, ownerAgent = 'orchestra') => {
      for (let i = 0; i < n; i++) await f.run(await f.goal({ ownerAgent }), { status: 'queued' });
    };

    it('holds a scope to 20 unfinished runs, also under a race', async () => {
      await fill(17);
      await fill(5, 'second');
      const answers = await Promise.all(Array.from({ length: 8 }, () => submit(scoped)));
      expect(answers.filter((res) => res.status === 202)).toHaveLength(3);
      const refused = answers.filter((res) => res.status !== 202);
      for (const res of refused) expect(res).toMatchObject({ status: 429, body: { errors: [{ code: 'AGENT_RUN_LIMIT' }] } });
      expect(await db.$count(agentGoals, eq(agentGoals.ownerAgent, 'orchestra'))).toBe(20);
      expect((await submit(admin)).status).toBe(202);
    });

    it('still answers a dispatch key when the scope is full or the site is frozen', async () => {
      await fill(19);
      const first = await Promise.all(Array.from({ length: 4 }, () => submit(scoped, { dispatchKey: 'last-slot-1' })));
      expect(first.map((res) => res.status).sort()).toEqual([200, 200, 200, 202]);
      await new KillSwitchService({ db, siteId: f.siteA }).freeze('site');
      expect((await submit(scoped, { dispatchKey: 'last-slot-1' })).status).toBe(200);
      expect(await submit(scoped)).toMatchObject({ status: 423, body: { errors: [{ code: 'FROZEN' }] } });
    });
  });

  it('leaves an administrator’s goal as it was', async () => {
    const res = await submit(admin, { assigneeAgent: 'writer', source: 'flow' });
    expect(res).toMatchObject({ status: 202, body: { data: { status: 'queued', goal: { assigneeAgent: 'writer', source: 'flow', createdBy: f.adminId } } } });
    expect(await goals()).toMatchObject([{ ownerAgent: null, dispatchKey: null }]);
    expect(await runs()).toMatchObject([{ agentName: 'writer', principalAgentScope: null }]);
  });
});
