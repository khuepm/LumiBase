import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { agentArtifacts, agentGoals, agentRuns, constitutions, type Database } from '@lumibase/database';
import { approvalFixture } from '../../__tests__/helpers/approval-fixture';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { agentRouter } from '../../routes/agent';
import { AgentArtifactService } from '../agent-artifact-service';
import * as resolution from '../ai-provider-resolution';
import { LLM_JUDGE_MAX_CONTENT_CHARS } from '../constitution-service';
import { GenerationQuotaError } from '../generation-quota';
import type { ConfiguredLLM, LLMMessage } from '../llm-provider';

/** A blocking `llm_judge` evaluator decides an artifact publish, on the whole content, and fails closed (B183). */
describe.skipIf(!hasDbIntegrationUrl)('artifact publish with an llm_judge constitution — DB integration', () => {
  let db: Database;
  const f = approvalFixture(() => db, 'appr_judge');

  beforeAll(async () => {
    db = await connectDbIntegration('artifact-llm-judge');
  });
  beforeEach(async () => {
    await f.setup();
    await db.insert(constitutions).values({
      siteId: f.SITE,
      version: 1,
      status: 'active',
      hash: 'hash_judge',
      evaluators: [{ id: 'tone', type: 'llm_judge', prompt: 'No insults.', blocking: true }],
    });
  });
  afterAll(async () => {
    if (db) await f.cleanup();
  });

  const judge = (chat: (messages: LLMMessage[]) => Promise<{ content: string }>) => {
    const spy = vi.fn(chat);
    return { spy, llm: { name: 'stub', model: 'stub', provider: { chat: spy } } as unknown as ConfiguredLLM };
  };
  const says = (content: string) => judge(async () => ({ content }));

  async function artifact(content: Record<string, unknown> = { body: 'hello' }) {
    const [goal] = await db.insert(agentGoals).values({ siteId: f.SITE, title: 'g' }).returning();
    const [run] = await db.insert(agentRuns).values({ siteId: f.SITE, goalId: goal!.id }).returning();
    const [row] = await db
      .insert(agentArtifacts)
      .values({ siteId: f.SITE, runId: run!.id, type: 'report', title: 't', content, hash: 'h', status: 'approved' })
      .returning();
    return row!.id;
  }
  const publish = (id: string, llm?: ConfiguredLLM, reason?: string) =>
    new AgentArtifactService(db, f.SITE, llm ? { llm } : {}).publishArtifact(id, reason);
  const stored = async (id: string) => (await db.select().from(agentArtifacts).where(eq(agentArtifacts.id, id)))[0]!;
  /** `{"body":"…"}` of exactly `length` characters. */
  const sized = (length: number, end = '') => ({ body: 'x'.repeat(length - 11 - end.length) + end });

  it('publishes what the judge passes, after asking once', async () => {
    const { spy, llm } = says('PASS fine');
    const id = await artifact();
    expect((await publish(id, llm)).allowed).toBe(true);
    expect(spy).toHaveBeenCalledTimes(1);
    expect((await stored(id)).status).toBe('published');
  });

  it('refuses what it fails, with the reason', async () => {
    const id = await artifact();
    expect(await publish(id, says('FAIL insults the reader').llm)).toMatchObject({ allowed: false, message: expect.stringContaining('insults the reader') });
    expect((await stored(id)).status).toBe('approved');
  });

  it('refuses when no model is configured, and when the model fails', async () => {
    const id = await artifact();
    expect(await publish(id)).toMatchObject({ allowed: false, message: expect.stringContaining('LLM_NOT_CONFIGURED') });
    const broken = judge(async () => { throw new Error('upstream down'); });
    expect(await publish(id, broken.llm)).toMatchObject({ allowed: false, message: expect.stringContaining('upstream down') });
  });

  it('judges the whole content or refuses: never a part of it', async () => {
    const atLimit = says('PASS');
    await publish(await artifact(sized(LLM_JUDGE_MAX_CONTENT_CHARS, 'VIOLATION')), atLimit.llm);
    expect(JSON.stringify(atLimit.spy.mock.calls[0])).toContain('VIOLATION');

    const over = says('PASS');
    expect(await publish(await artifact(sized(LLM_JUDGE_MAX_CONTENT_CHARS + 1)), over.llm)).toMatchObject({
      allowed: false,
      message: expect.stringContaining('LLM_JUDGE_CONTENT_TOO_LARGE'),
    });
    expect(over.spy).not.toHaveBeenCalled();
  });

  const quota = () => judge(async () => { throw new GenerationQuotaError('AI_GENERATION_QUOTA_EXCEEDED', 'Quota used up.', 60); });

  it.each([
    ['a refusal', () => says('FAIL no').llm],
    ['no model', () => undefined],
    ['an exhausted quota', () => quota().llm],
  ])('an override publishes over %s and is recorded', async (_label, llm) => {
    const id = await artifact();
    expect((await publish(id, llm(), 'checked by hand')).allowed).toBe(true);
    expect((await stored(id)).metadata).toMatchObject({ overrideReason: 'checked by hand', constitutionOverridden: true });
  });

  it('the route uses the site model, and reports an exhausted quota as one', async () => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', f.SITE);
      c.set('auth', { userId: f.ADMIN, roles: ['admin'], raw: {} });
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      await next();
    });
    app.route('/agent', agentRouter);
    const post = async (llm: ConfiguredLLM) => {
      const resolve = vi.spyOn(resolution, 'resolveBudgetedConfiguredLLM').mockResolvedValue(llm);
      const id = await artifact();
      const res = await app.request(`/agent/artifacts/${id}/publish`, { method: 'POST', body: '{}' }, {});
      resolve.mockRestore();
      return { status: res.status, body: await res.text(), after: (await stored(id)).status };
    };
    expect(await post(says('PASS').llm)).toMatchObject({ status: 200, after: 'published' });
    const refused = await post(quota().llm);
    expect(refused).toMatchObject({ status: 429, body: expect.stringContaining('AI_GENERATION_QUOTA_EXCEEDED'), after: 'approved' });
  });
});
