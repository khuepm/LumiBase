import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq } from 'drizzle-orm';
import { agentToolCalls, permissions, policies, roles, rolePolicies, settings, type Database } from '@lumibase/database';
import { mcpRouter } from '../routes/mcp';
import { CONTENT_OS_SETTINGS_KEY } from '../services/feature-flags';
import { contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** Agent run tools over MCP (#1116), through the real guards and harness, on REAL PostgreSQL. */

const EDITOR = 'role_1116_tools_editor';

describe.skipIf(!hasDbIntegrationUrl)('#1116 agent run tools — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let scoped: Caller;
  let editor: Caller;
  let own: string;
  let foreign: string;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-run-tools');
    f = contractFixture(db, '1116_tools');
    f.app.route('/api/v1/mcp', mcpRouter);
  });
  beforeEach(async () => {
    await f.reset();
    await f.setFlag(true);
    await db
      .insert(settings)
      .values({ siteId: f.siteA, key: CONTENT_OS_SETTINGS_KEY, scope: 'site', value: { mcp: true } })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: { mcp: true } } });
    await db.insert(roles).values({ id: EDITOR, siteId: f.siteA, name: 'Editor', key: EDITOR });
    await db.insert(policies).values({ id: EDITOR, siteId: f.siteA, name: 'Editor', key: EDITOR });
    await db.insert(permissions).values({ siteId: f.siteA, policyId: EDITOR, collection: 'posts', action: 'read', fields: ['*'] });
    await db.insert(rolePolicies).values({ roleId: EDITOR, policyId: EDITOR });
    scoped = await f.key({ agentScope: 'orchestra', roleId: EDITOR });
    editor = await f.key({ roleId: EDITOR });
    own = await f.run(await f.goal({ ownerAgent: 'orchestra', title: 'mine' }), { principalAgentScope: 'orchestra' });
    foreign = await f.run(await f.goal({ ownerAgent: 'other', title: 'CANARY' }), { principalAgentScope: 'other' });
  });
  afterAll(async () => {
    if (db) await f.clean();
  });

  async function rpc(caller: Caller, method: string, params: Record<string, unknown> = {}) {
    const res = await f.request(caller, 'POST', '/api/v1/mcp', { jsonrpc: '2.0', id: 1, method, params });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.result;
  }
  const call = async (caller: Caller, name: string, args: Record<string, unknown> = {}) =>
    (await rpc(caller, 'tools/call', { name, arguments: args })).structuredContent;

  it('shows an agent its own runs', async () => {
    expect(await call(scoped, 'getAgentRun', { runId: own })).toMatchObject({ status: 'executed', data: { id: own, terminal: true } });
    expect(await call(scoped, 'getAgentRun', { runId: own, includeResult: true })).toMatchObject({
      status: 'executed',
      data: { schemaVersion: 1, complete: true, goal: { title: 'mine' } },
    });
    const list = await call(scoped, 'listAgentRuns', { status: ['succeeded', 'failed'] });
    expect(list.data.runs.map((run: { id: string }) => run.id)).toEqual([own]);
  });

  it("answers another agent's run like one that does not exist", async () => {
    for (const includeResult of [false, true]) {
      const [theirs, none] = [
        await call(scoped, 'getAgentRun', { runId: foreign, includeResult }),
        await call(scoped, 'getAgentRun', { runId: 'nope', includeResult }),
      ];
      expect(theirs).toMatchObject({ code: 'NOT_FOUND' });
      expect({ ...theirs, toolCallId: 0, runId: 0, goalId: 0 }).toEqual({ ...none, toolCallId: 0, runId: 0, goalId: 0 });
    }
  });

  it('refuses a caller who may read items but is no agent, and does not offer it the tools', async () => {
    for (const [name, args] of [['getAgentRun', { runId: own }], ['listAgentRuns', {}]] as const) {
      expect(await call(editor, name, args)).toMatchObject({ code: 'FORBIDDEN' });
    }
    const names = async (caller: Caller) => (await rpc(caller, 'tools/list')).tools.map((tool: { name: string }) => tool.name);
    expect(await names(editor)).not.toContain('listAgentRuns');
    expect(await names(scoped)).toEqual(expect.arrayContaining(['listItems', 'getAgentRun', 'listAgentRuns']));
  });

  it('refuses an agent-scoped key while the feature is off, and shows an administrator everything', async () => {
    await f.setFlag(false);
    expect(await call(scoped, 'getAgentRun', { runId: own })).toMatchObject({ code: 'FORBIDDEN' });
    expect(await call(await f.admin(), 'getAgentRun', { runId: foreign })).toMatchObject({ status: 'executed', data: { id: foreign } });
  });

  it('refuses bad arguments and cursors', async () => {
    expect(await call(scoped, 'listAgentRuns', { cursor: 'x' })).toMatchObject({ code: 'INVALID_CURSOR' });
    expect(await call(scoped, 'listAgentRuns', { ownerAgent: 'other' })).not.toMatchObject({ status: 'executed' });
  });

  it('is not available to a queued run, which has no request to ask about', async () => {
    const res = await f.request(scoped, 'POST', '/api/v1/agent/goals', {
      title: 'peek',
      execution: 'async',
      task: { skillName: 'getAgentRun', arguments: { runId: foreign } },
    });
    await f.work();
    const [entry] = await db.select().from(agentToolCalls).where(eq(agentToolCalls.runId, res.body.data.runId));
    expect(entry).toMatchObject({ status: 'failed' });
    expect(JSON.stringify(entry)).not.toContain('CANARY');
  });
});
