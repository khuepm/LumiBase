import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { agentApprovals, agentArtifacts, agentToolCalls, type Database } from '@lumibase/database';
import { RUN_OUTPUT_MAX_BYTES, runResultV1Schema } from '@lumibase/contracts';
import { AgentRunReadService } from '../services/agent-run-read-service';
import { contractFixture, type Caller, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** `GET /agent/runs/:id/result` (#1116) through the real guard chain, on REAL PostgreSQL. */

describe.skipIf(!hasDbIntegrationUrl)('#1116 agent run result — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let admin: Caller;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-run-result');
    f = contractFixture(db, '1116_result');
  });
  beforeEach(async () => {
    await f.reset();
    admin = await f.admin();
  });
  afterAll(async () => {
    if (db) await f.clean();
  });

  const result = (run: string, query = '') => f.request(admin, 'GET', `/api/v1/agent/runs/${run}/result${query}`);
  const call = (runId: string, values: Partial<typeof agentToolCalls.$inferInsert> = {}) =>
    db.insert(agentToolCalls).values({ siteId: f.siteA, runId, toolName: 'updateItem', status: 'executed', ...values });

  it('returns a finished run in the published shape, tool calls in order', async () => {
    const goal = await f.goal({ title: 'Translate', dispatchKey: 'orch-0001', successCriteria: { locale: 'vi' } });
    const run = await f.run(goal, {
      finishedAt: new Date(),
      metrics: { stopReason: 'completed', usage: { source: 'meter', modelCalls: 2, inputTokens: 10, outputTokens: 5, unreportedCalls: 0 } },
    });
    await call(run, { toolName: 'second', createdAt: new Date(2000), cost: { estimatedTokens: 7, usageSource: 'estimated' } });
    await call(run, { toolName: 'first', createdAt: new Date(1000), input: { id: 'a' }, output: { ok: true }, cost: { tokens: 100, usd: 0.25 } });
    await db.insert(agentArtifacts).values({ siteId: f.siteA, runId: run, type: 'schema_diff', title: 'Diff', content: { a: 1 }, hash: 'h' });

    const res = await result(run);
    expect(res.status).toBe(200);
    expect(runResultV1Schema.parse(res.body.data)).toEqual(res.body.data);
    expect(res.body.data).toMatchObject({
      schemaVersion: 1,
      complete: true,
      run: { id: run, stopReason: 'completed', counts: { toolCalls: 2 } },
      goal: { id: goal, title: 'Translate', dispatchKey: 'orch-0001', successCriteria: { locale: 'vi' } },
      toolCalls: [{ toolName: 'first', input: { id: 'a' }, output: { ok: true }, outputWithheld: null }, { toolName: 'second' }],
      artifacts: [{ type: 'schema_diff', content: { a: 1 }, contentWithheld: null }],
      usage: {
        metered: { source: 'meter', modelCalls: 2, inputTokens: 10, outputTokens: 5, unreportedCalls: 0 },
        reported: { source: 'skill_report', tokens: 107, usd: 0.25 },
      },
      truncated: { toolCalls: false, artifacts: false },
    });
    expect(await result(run, '?schemaVersion=1')).toEqual(res);
  });

  it('answers for a run that is still open, with approvals and questions apart', async () => {
    const run = await f.run(await f.goal(), { status: 'awaiting_approval' });
    const row = { siteId: f.siteA, runId: run, subjectType: 'tool_call', subjectId: 'x', decisionReason: 'private note' };
    await db.insert(agentApprovals).values([row, { ...row, kind: 'question', status: 'answered' }]);
    const { status, body } = await result(run);
    expect(status).toBe(200);
    expect(body.data.complete).toBe(false);
    expect(body.data.approvals).toMatchObject([{ kind: 'approval', status: 'pending' }]);
    expect(body.data.questions).toMatchObject([{ kind: 'question', status: 'answered' }]);
    expect(Object.keys(body.data.approvals[0]).sort()).toEqual(['createdAt', 'decidedAt', 'expiresAt', 'id', 'kind', 'status']);
    expect(body.data.usage.metered).toBeNull();
  });

  it('masks secret-looking keys again when it reads', async () => {
    const run = await f.run(await f.goal());
    const secret = { apiKey: 'CANARY', nested: { password: 'CANARY' }, kept: 1 };
    await call(run, { input: secret, output: secret });
    await db.insert(agentArtifacts).values({ siteId: f.siteA, runId: run, type: 'prompt', title: 'P', content: secret, hash: 'h' });
    const { body } = await result(run);
    const masked = { apiKey: '[masked]', nested: { password: '[masked]' }, kept: 1 };
    expect(body.data.toolCalls[0]).toMatchObject({ input: masked, output: masked });
    expect(body.data.artifacts[0].content).toEqual(masked);
    expect(JSON.stringify(body)).not.toContain('CANARY');
  });

  it('bounds every value and the number of rows, and says so', async () => {
    const run = await f.run(await f.goal());
    const big = { text: 'é'.repeat(35 * 1024) };
    const bytes = 70 * 1024 + JSON.stringify({ text: '' }).length;
    await call(run, { input: big, output: big, createdAt: new Date(0) });
    await call(run, { output: { text: 'x'.repeat(RUN_OUTPUT_MAX_BYTES - 11) }, createdAt: new Date(1) });
    await db.insert(agentToolCalls).values(
      Array.from({ length: 199 }, (_, i) => ({ siteId: f.siteA, runId: run, toolName: 't', cost: { tokens: 1 }, createdAt: new Date(2 + i) })),
    );
    await db.insert(agentArtifacts).values(
      Array.from({ length: 101 }, (_, i) => ({ siteId: f.siteA, runId: run, type: 'prompt', title: 'P', content: i ? {} : big, hash: 'h', createdAt: new Date(i) })),
    );
    const { data } = (await result(run)).body;
    expect(data.toolCalls).toHaveLength(200);
    expect(data.toolCalls[0]).toMatchObject({ input: { truncated: true, bytes }, output: { truncated: true, bytes } });
    expect(data.toolCalls[1].output.text).toHaveLength(RUN_OUTPUT_MAX_BYTES - 11);
    expect(data.artifacts).toHaveLength(100);
    expect(data.artifacts[0].content).toEqual({ truncated: true, bytes });
    expect(data.truncated).toEqual({ toolCalls: true, artifacts: true });
    // The total covers the rows that were cut off.
    expect(data.usage.reported.tokens).toBe(199);
  });

  it('refuses an unknown schema version', async () => {
    const run = await f.run(await f.goal());
    for (const version of ['2', '', '01', 'x']) {
      const res = await result(run, `?schemaVersion=${version}`);
      expect(res.status, version).toBe(400);
      expect(res.body.errors[0]).toMatchObject({ code: 'UNSUPPORTED_SCHEMA_VERSION', supported: [1] });
    }
  });

  it('never mixes in rows of another site', async () => {
    const run = await f.run(await f.goal());
    // Rows of site B pointing at a run of site A: only the site filter keeps them out.
    const foreign = { siteId: f.siteB, runId: run };
    await db.insert(agentToolCalls).values({ ...foreign, toolName: 'x', output: { leak: 1 }, cost: { tokens: 5 } });
    await db.insert(agentApprovals).values({ ...foreign, subjectType: 'tool_call', subjectId: 'x' });
    await db.insert(agentArtifacts).values({ ...foreign, type: 'prompt', title: 'P', hash: 'h' });
    const { data } = (await result(run)).body;
    expect(data).toMatchObject({ toolCalls: [], approvals: [], artifacts: [], usage: { reported: { tokens: 0 } } });
    expect(data.run.counts).toEqual({ toolCalls: 0, pendingApprovals: 0, pendingQuestions: 0 });

    const missing = await result('run_missing');
    expect(missing.status).toBe(404);
    expect(await f.request(await f.admin(f.siteB), 'GET', `/api/v1/agent/runs/${run}/result`)).toEqual(missing);
  });

  it('shows an agent-scoped caller content only from runs executed under its scope', async () => {
    const reads = new AgentRunReadService(db, f.siteA);
    const goal = await f.goal({ ownerAgent: 'orchestra' });
    const access = { kind: 'agent', scope: 'orchestra', apiKeyId: 'k' } as const;
    for (const scope of ['orchestra', null, 'other']) {
      const run = await f.run(goal, { principalAgentScope: scope });
      await call(run, { input: { a: 1 }, output: { b: 2 }, error: 'e' });
      await db.insert(agentArtifacts).values({ siteId: f.siteA, runId: run, type: 'prompt', title: 'P', content: { c: 3 }, hash: 'h' });
      const own = scope === 'orchestra';
      const outcome = own ? null : 'executed_by_other_principal';
      const data = (await reads.runResult(access, run))!;
      expect(data.toolCalls[0], String(scope)).toMatchObject({
        toolName: 'updateItem',
        status: 'executed',
        error: 'e',
        input: own ? { a: 1 } : null,
        output: own ? { b: 2 } : null,
        outputWithheld: outcome,
      });
      expect(data.artifacts[0], String(scope)).toMatchObject({ content: own ? { c: 3 } : null, contentWithheld: outcome });
      expect((await reads.runResult({ kind: 'admin' }, run))!.toolCalls[0]!.output).toEqual({ b: 2 });
    }
  });

  // @covers agent-run-contract 9.4
  it('withholds the content of an artifact when the run has nothing else to withhold', async () => {
    const reads = new AgentRunReadService(db, f.siteA);
    const goal = await f.goal({ ownerAgent: 'orchestra' });
    const access = { kind: 'agent', scope: 'orchestra', apiKeyId: 'k' } as const;
    const artifactOf = async (scope: string | null) => {
      const run = await f.run(goal, { principalAgentScope: scope });
      await db.insert(agentArtifacts).values({ siteId: f.siteA, runId: run, type: 'prompt', title: 'P', content: { c: 'only here' }, hash: 'h' });
      return run;
    };
    for (const scope of [null, 'other']) {
      const run = await artifactOf(scope);
      const data = (await reads.runResult(access, run))!;
      expect(data.toolCalls).toEqual([]);
      expect(data.artifacts, String(scope)).toEqual([
        expect.objectContaining({ type: 'prompt', title: 'P', hash: 'h', content: null, contentWithheld: 'executed_by_other_principal' }),
      ]);
      expect(JSON.stringify(data)).not.toContain('only here');
      expect((await reads.runResult({ kind: 'admin' }, run))!.artifacts[0]).toMatchObject({ content: { c: 'only here' }, contentWithheld: null });
    }
    const own = (await reads.runResult(access, await artifactOf('orchestra')))!;
    expect(own.artifacts[0]).toMatchObject({ content: { c: 'only here' }, contentWithheld: null });
  });
});
