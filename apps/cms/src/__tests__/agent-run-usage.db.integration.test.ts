import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentRuns, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { eq } from 'drizzle-orm';
import { AgentRunReadService } from '../services/agent-run-read-service';
import { AgentRunService } from '../services/agent-run-service';
import { processAgentRunJob } from '../services/agent-run-worker';
import { AISecureHarness } from '../services/ai-harness';
import { contractFixture, type ContractFixture } from './helpers/agent-run-contract';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** Token usage counted by Core for a queued run (#1116): real worker and harness, stubbed model HTTP. */

const USAGE = { prompt_tokens: 120, completion_tokens: 30 };

describe.skipIf(!hasDbIntegrationUrl)('#1116 metered run usage — DB integration', { timeout: 120_000 }, () => {
  let db: Database;
  let f: ContractFixture;
  let onModelCall: () => Promise<void>;

  beforeAll(async () => {
    db = await connectDbIntegration('agent-run-usage');
    f = contractFixture(db, '1116_usage');
  });
  beforeEach(async () => {
    await f.reset();
    onModelCall = async () => undefined;
    vi.stubGlobal('fetch', async () => {
      await onModelCall();
      return Response.json({
        choices: [{ message: { role: 'assistant', content: '[]' }, finish_reason: 'stop' }],
        usage: USAGE,
      });
    });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (db) await f.clean();
  });

  async function execute(skillName: string, args: Record<string, unknown>, capability: string, meanwhile?: (runId: string) => Promise<void>) {
    const run = await new AgentRunService(db, f.siteA).ensureRun({ title: skillName, status: 'queued' });
    if (meanwhile) onModelCall = () => meanwhile(run.runId);
    await processAgentRunJob(
      { db, cache: new MemoryCacheProvider(), env: { LLM_PROVIDER: 'openai', OPENAI_API_KEY: 'stub' } } as never,
      { siteId: f.siteA, goalId: run.goalId, runId: run.runId, skillName, arguments: args, capabilities: [capability], principal: null },
    );
    return (await new AgentRunReadService(db, f.siteA).runResult({ kind: 'admin' }, run.runId))!;
  }
  const suggest = (meanwhile?: (runId: string) => Promise<void>) =>
    execute('aiSuggestField', { collection: 'articles', description: 'posts' }, 'schema:read', meanwhile);

  it('stores what the provider reported', async () => {
    const result = await suggest();
    expect(result.run).toMatchObject({ status: 'succeeded', error: null });
    expect(result.usage.metered).toEqual({ source: 'meter', modelCalls: 1, inputTokens: 120, outputTokens: 30, unreportedCalls: 0 });
    expect(result.usage.reported.tokens).toBe(150);
  });

  it('is not moved by what a skill says about itself', async () => {
    const forged = { tokens: 999_999, usd: 500, usage: { source: 'meter', modelCalls: 9 }, source: 'meter' };
    const skill = vi
      .spyOn(AISecureHarness.prototype as unknown as { runSkill(): Promise<unknown> }, 'runSkill')
      .mockResolvedValue({ success: true, data: { meta: forged, usage: forged.usage } });
    const result = await execute('listCollections', {}, 'schema:read');
    expect(skill).toHaveBeenCalledOnce();
    skill.mockRestore();
    expect(result.run).toMatchObject({ status: 'succeeded', error: null });
    expect(result.usage.reported).toEqual({ source: 'skill_report', tokens: 999_999, usd: 500 });
    expect(result.usage.metered).toEqual({ source: 'meter', modelCalls: 0, inputTokens: 0, outputTokens: 0, unreportedCalls: 0 });
  });

  it('keeps usage and stop reason of a run cancelled while the model was answering', async () => {
    const result = await suggest(async (runId) => {
      expect(await new AgentRunService(db, f.siteA).cancelRun(runId)).toMatchObject({ status: 'cancelled' });
    });
    // The status is the harness's to decide: the skill that was running did finish.
    expect(result.run).toMatchObject({ terminal: true, stopReason: 'cancelled_by_user' });
    expect(result.usage.metered).toMatchObject({ modelCalls: 1, inputTokens: 120 });
  });

  it('does not lose usage to a cancel that had read the metrics before', async () => {
    const result = await suggest(async (runId) => {
      const service = new AgentRunService(db, f.siteA);
      const row = (await service.getRun(runId))!;
      // Lands after the model call was recorded, writing what it read before it.
      const record = AgentRunService.prototype.recordMeteredUsage;
      vi.spyOn(AgentRunService.prototype, 'recordMeteredUsage').mockImplementationOnce(async function (this: AgentRunService, id, usage) {
        await record.call(this, id, usage);
        vi.spyOn(service, 'getRun').mockResolvedValueOnce(row);
        expect((await service.cancelRun(id))?.metrics).toMatchObject({ usage: { modelCalls: 0 } });
      });
    });
    vi.restoreAllMocks();
    expect(result.run.stopReason).toBe('cancelled_by_user');
    expect(result.usage.metered).toMatchObject({ modelCalls: 1, inputTokens: 120 });
  });

  it('does not touch another site, the status or updated_at, and never throws', async () => {
    const run = await f.run(await f.goal(), { status: 'awaiting_approval', updatedAt: new Date(1000) });
    const usage = { source: 'meter', modelCalls: 1, inputTokens: 1, outputTokens: 1, unreportedCalls: 0 } as const;
    const row = async () => (await db.select().from(agentRuns).where(eq(agentRuns.id, run)))[0]!;
    await new AgentRunService(db, f.siteB).recordMeteredUsage(run, usage);
    expect((await row()).metrics).toEqual({});
    await new AgentRunService(db, f.siteA).recordMeteredUsage(run, usage);
    expect(await row()).toMatchObject({ status: 'awaiting_approval', updatedAt: new Date(1000), metrics: { usage } });

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const broken = { update: () => { throw new Error('db down'); } } as unknown as Database;
    await expect(new AgentRunService(broken, f.siteA).recordMeteredUsage(run, usage)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});
