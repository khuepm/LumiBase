/**
 * Per-site budget for paid generation calls (security hardening F3) and the
 * fail-closed model spend bound (F4).
 *
 * REAL PostgreSQL, the real routers (`/ai/chat`, `/mcp`, `/intents`), the real
 * async Copilot worker and agent-run worker, the real `OpenAIProvider` with
 * `fetch` stubbed, and the runtime's real `MemoryCacheProvider` for the
 * counters. Every refusal is checked to happen with ZERO provider calls.
 */
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MemoryCacheProvider, MemoryRateLimiter, type CacheProvider } from '@lumibase/runtime';
import {
  agentRuns,
  aiConversations,
  aiMessages,
  flowRuns,
  roles,
  settings,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../env';
import { withAiIpRateLimit } from '../../middleware/ai-ip-rate-limit';
import { withRateLimit } from '../../middleware/rate-limit';
import { aiRouter } from '../ai';
import { agentRouter } from '../agent';
import { intentsRouter } from '../intents';
import { mcpRouter } from '../mcp';
import { AgentRunService } from '../../services/agent-run-service';
import { ConstitutionService } from '../../services/constitution-service';
import { processAgentRunJob } from '../../services/agent-run-worker';
import { executeAiChatRun } from '../../services/ai-chat-run-worker';
import { DecisionQuotaLedger, DEFAULT_DECISION_QUOTA } from '../../services/decision-governance';
import { createPendingRun } from '../../services/flow-run-service';
import {
  DEFAULT_GENERATION_QUOTA,
  GENERATION_SETTINGS_KEY,
  GenerationQuotaLedger,
} from '../../services/generation-quota';

const SITE = 'site_f3_quota';
const ADMIN = 'usr_f3_admin';
const ADMIN2 = 'usr_f3_admin2';
const ADMIN_ROLE = 'role_f3_admin';
const BASE_ENV = {
  LLM_PROVIDER: 'openai',
  OPENAI_API_KEY: 'sk-test-f3-not-a-key',
  ENCRYPTION_KEY: Buffer.alloc(32, 3).toString('base64'),
  LUMIBASE_ENV: 'development',
};

type Env = Record<string, string>;

describe.skipIf(!hasDbIntegrationUrl)('F3 AI generation quota — DB integration', () => {
  let db: Database;
  let cache: CacheProvider;
  let modelCalls: Array<{ tools: number }>;
  let usage: { prompt_tokens: number; completion_tokens: number } | null;
  let runtimeExtras: Record<string, unknown>;

  beforeAll(async () => {
    db = await connectDbIntegration('ai-generation-quota');
  });

  const cleanup = async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(inArray(users.id, [ADMIN, ADMIN2]));
  };
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  beforeEach(async () => {
    await cleanup();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'F3 quota',
    });
    await db.insert(users).values([
      { id: ADMIN, email: 'f3-admin@example.dev' },
      { id: ADMIN2, email: 'f3-admin2@example.dev' },
    ]);
    await db.insert(roles).values({ id: ADMIN_ROLE, siteId: SITE, name: 'Admin', adminAccess: true, appAccess: true });
    await db.insert(userSites).values([
      { userId: ADMIN, siteId: SITE, roleId: ADMIN_ROLE },
      { userId: ADMIN2, siteId: SITE, roleId: ADMIN_ROLE },
    ]);
    await db.insert(settings).values({ siteId: SITE, key: 'contentOs', value: { mcp: true } });

    cache = new MemoryCacheProvider();
    runtimeExtras = {};
    modelCalls = [];
    usage = { prompt_tokens: 900, completion_tokens: 100 };
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (new URL(url).hostname === 'api.openai.com') {
        const body = JSON.parse(String(init.body)) as { tools?: unknown[] };
        modelCalls.push({ tools: body.tools?.length ?? 0 });
        return new Response(JSON.stringify({
          choices: [{ message: { content: '[]' } }],
          ...(usage ? { usage } : {}),
        }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const studioUser = (userId: string) =>
    ({ type: 'user', userId, email: `${userId}@example.dev`, roles: ['admin'], raw: {} }) as unknown as AuthPrincipal;

  function app(auth: AuthPrincipal) {
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('auth', auth);
      c.set('ip', '203.0.113.30');
      c.set('requestId', 'req_f3');
      c.set('runtime', { cache, queue: { enqueue: async () => 'job' }, ...runtimeExtras } as never);
      await next();
    });
    hono.route('/ai', aiRouter);
    hono.route('/mcp', mcpRouter);
    hono.route('/intents', intentsRouter);
    hono.route('/agent', agentRouter);
    return hono;
  }

  const chat = (env: Env = {}, userId = ADMIN, headers: Record<string, string> = {}) =>
    app(studioUser(userId)).request('/ai/chat', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ message: 'hello' }),
    }, { ...BASE_ENV, ...env });

  let rpcId = 0;
  const mcpSuggest = async (env: Env = {}, userId = ADMIN) => {
    const res = await app(studioUser(userId)).request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: ++rpcId, method: 'tools/call',
        params: { name: 'aiSuggestField', arguments: { collection: 'articles', description: 'blog posts' } },
      }),
    }, { ...BASE_ENV, ...env });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { result: { isError?: boolean; structuredContent?: Record<string, unknown> } };
    return json.result;
  };

  const errorOf = async (res: Response) => ((await res.json()) as { errors: Array<{ code: string; retryAfterSeconds?: number }> }).errors[0]!;

  const storedMessages = async () =>
    db
      .select({ id: aiMessages.id })
      .from(aiMessages)
      .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
      .where(eq(aiConversations.siteId, SITE));

  const hourKey = () => Math.floor(Date.now() / 3_600_000);
  const dayKey = () => Math.floor(Date.now() / 86_400_000);
  const read = (key: string) => cache.increment(key, 0);

  // ---------------------------------------------------------------------------
  // Dimensions
  // ---------------------------------------------------------------------------

  it('site requests per hour: refuses at the boundary with 429 + Retry-After, no provider call', async () => {
    const env = { AI_SITE_REQUESTS_PER_HOUR: '3' };
    for (let i = 0; i < 3; i++) expect((await chat(env)).status).toBe(200);
    expect(modelCalls).toHaveLength(3);
    const res = await chat(env, ADMIN2);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await errorOf(res)).toMatchObject({ code: 'AI_GENERATION_QUOTA_EXCEEDED' });
    expect(modelCalls).toHaveLength(3);
  });

  it('refused before the user turn is stored', async () => {
    const env = { AI_SITE_REQUESTS_PER_HOUR: '1' };
    expect((await chat(env)).status).toBe(200);
    const before = (await storedMessages()).length;
    expect((await chat(env)).status).toBe(429);
    expect((await storedMessages()).length).toBe(before);
  });

  it('per-principal cap: blocks that principal only, a different principal still gets through', async () => {
    const env = { AI_PRINCIPAL_REQUESTS_PER_HOUR: '2' };
    expect((await chat(env, ADMIN)).status).toBe(200);
    expect((await chat(env, ADMIN)).status).toBe(200);
    const res = await chat(env, ADMIN);
    expect(res.status).toBe(429);
    expect(res.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(await errorOf(res)).toMatchObject({ code: 'AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED' });
    expect((await chat(env, ADMIN2)).status).toBe(200);
    expect(modelCalls).toHaveLength(3);
  });

  it('tokens per day: refuses when the daily budget is used, settlement uses provider usage', async () => {
    usage = { prompt_tokens: 40_000, completion_tokens: 10_000 };
    // 100,000 used; the next reservation (tool catalogue + output cap) does not fit in 5,000 more.
    const env = { AI_SITE_TOKENS_PER_DAY: '105000' };
    expect((await chat(env)).status).toBe(200);
    // Charged exactly what the provider reported, not the reservation estimate.
    expect(await read(`gq:${SITE}:tok:${dayKey()}`)).toBe(50_000);
    expect((await chat(env)).status).toBe(200);
    expect(await read(`gq:${SITE}:tok:${dayKey()}`)).toBe(100_000);
    const res = await chat(env);
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toMatchObject({ code: 'AI_GENERATION_BUDGET_EXCEEDED' });
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(modelCalls).toHaveLength(2);
  });

  it('settlement falls back to the estimate when the provider reports no usage', async () => {
    usage = null;
    expect((await chat()).status).toBe(200);
    const charged = await read(`gq:${SITE}:tok:${dayKey()}`);
    // The whole tool catalogue plus the output cap: well above a few hundred tokens.
    expect(charged).toBeGreaterThan(1_000);
  });

  it('concurrency: calls in flight above the limit are refused while the others run', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetchMock = vi.fn(async () => {
      modelCalls.push({ tools: 0 });
      await gate;
      return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    const env = { AI_SITE_MAX_CONCURRENT: '2' };
    const first = chat(env);
    const second = chat(env, ADMIN2);
    await vi.waitFor(() => expect(modelCalls).toHaveLength(2));
    const third = await chat(env);
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('1');
    expect(await errorOf(third)).toMatchObject({ code: 'AI_GENERATION_CONCURRENCY_LIMITED' });
    release();
    expect((await first).status).toBe(200);
    expect((await second).status).toBe(200);
    expect(modelCalls).toHaveLength(2);
    // The slots are free again.
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 })));
    expect((await chat(env)).status).toBe(200);
  });

  it('a site setting tightens the platform ceiling but cannot raise it', async () => {
    await db.insert(settings).values({ siteId: SITE, key: GENERATION_SETTINGS_KEY, value: { requestsPerHour: 1, principalRequestsPerHour: 1000 } });
    const env = { AI_SITE_REQUESTS_PER_HOUR: '5', AI_PRINCIPAL_REQUESTS_PER_HOUR: '2' };
    expect((await chat(env)).status).toBe(200);
    // Tightened: site says 1 per hour although the platform allows 5.
    expect(await errorOf(await chat(env, ADMIN2))).toMatchObject({ code: 'AI_GENERATION_QUOTA_EXCEEDED' });

    // Raised: the site asks for 1000 per principal, the platform ceiling of 2 holds.
    await db.update(settings).set({ value: { requestsPerHour: 1000, principalRequestsPerHour: 1000 } })
      .where(and(eq(settings.siteId, SITE), eq(settings.key, GENERATION_SETTINGS_KEY)));
    cache = new MemoryCacheProvider();
    expect((await chat(env)).status).toBe(200);
    expect((await chat(env)).status).toBe(200);
    expect(await errorOf(await chat(env))).toMatchObject({ code: 'AI_GENERATION_PRINCIPAL_QUOTA_EXCEEDED' });
  });

  it('defaults: 300 per site per hour, 120 per principal, 4 in flight, 5,000,000 tokens per day', () => {
    expect(DEFAULT_GENERATION_QUOTA).toEqual({
      requestsPerHour: 300, maxConcurrent: 4, budgetPerDay: 5_000_000, principalRequestsPerHour: 120,
    });
  });

  // ---------------------------------------------------------------------------
  // Fail closed (F3) — and the model bound does not depend on the limiter (F4)
  // ---------------------------------------------------------------------------

  it('accounting unavailable (cache.increment throws): 503, nothing stored, no provider call', async () => {
    cache = { increment: async () => { throw new Error('counter down'); } } as unknown as CacheProvider;
    const res = await chat();
    expect(res.status).toBe(503);
    expect(await errorOf(res)).toMatchObject({ code: 'AI_GENERATION_QUOTA_UNAVAILABLE' });
    expect(await storedMessages()).toHaveLength(0);
    const tool = await mcpSuggest();
    expect(tool.isError).toBe(true);
    expect(tool.structuredContent).toMatchObject({ code: 'AI_GENERATION_QUOTA_UNAVAILABLE' });
    expect(modelCalls).toHaveLength(0);
  });

  it('no runtime cache at all: 503, no provider call', async () => {
    cache = undefined as unknown as CacheProvider;
    expect((await chat()).status).toBe(503);
    expect(modelCalls).toHaveLength(0);
  });

  it('a counter that answers garbage fails closed', async () => {
    cache = { increment: async () => Number.NaN } as unknown as CacheProvider;
    expect((await chat()).status).toBe(503);
    expect(modelCalls).toHaveLength(0);
  });

  it('F4: rate limiters unavailable (fail-open) AND cache.increment throwing → still no model call', async () => {
    // Both limiters on the AI surface fail open when their store is down…
    const brokenLimiter = { consume: async () => { throw new Error('limiter down'); } };
    runtimeExtras = { rateLimiter: brokenLimiter };
    cache = { increment: async () => { throw new Error('counter down'); } } as unknown as CacheProvider;
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('auth', studioUser(ADMIN));
      c.set('ip', '203.0.113.31');
      c.set('requestId', 'req_f4');
      c.set('runtime', { cache, rateLimiter: brokenLimiter, queue: { enqueue: async () => 'job' } } as never);
      await next();
    });
    hono.use('*', withAiIpRateLimit(), withRateLimit());
    hono.route('/ai', aiRouter);
    hono.route('/mcp', mcpRouter);
    const chatRes = await hono.request('/ai/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hi' }),
    }, BASE_ENV);
    // …the request passes the limiters, and the quota still refuses it.
    expect(chatRes.status).toBe(503);
    const mcpRes = await hono.request('/mcp', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aiSuggestField', arguments: { collection: 'articles', description: 'x' } } }),
    }, BASE_ENV);
    expect(mcpRes.status).toBe(200);
    const body = (await mcpRes.json()) as { result: { isError?: boolean; structuredContent?: Record<string, unknown> } };
    expect(body.result.isError).toBe(true);
    expect(body.result.structuredContent).toMatchObject({ code: 'AI_GENERATION_QUOTA_UNAVAILABLE' });
    expect(modelCalls).toHaveLength(0);
  });

  it('F4: the quota does not route through the rate limiter (a working limiter does not admit a dead counter)', async () => {
    runtimeExtras = { rateLimiter: new MemoryRateLimiter() };
    cache = { increment: async () => { throw new Error('counter down'); } } as unknown as CacheProvider;
    expect((await chat()).status).toBe(503);
    expect(modelCalls).toHaveLength(0);
  });

  // ---------------------------------------------------------------------------
  // Every surface is charged
  // ---------------------------------------------------------------------------

  it('a harness generation skill via MCP tools/call is charged and refused at the boundary', async () => {
    const env = { AI_SITE_REQUESTS_PER_HOUR: '1' };
    const ok = await mcpSuggest(env);
    expect(ok.isError).not.toBe(true);
    expect(modelCalls).toHaveLength(1);
    expect(await read(`gq:${SITE}:req:${hourKey()}`)).toBe(1);
    expect(await read(`gq:${SITE}:preq:user:${ADMIN}:${hourKey()}`)).toBe(1);
    const refused = await mcpSuggest(env, ADMIN2);
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toMatchObject({ code: 'AI_GENERATION_QUOTA_EXCEEDED' });
    expect(modelCalls).toHaveLength(1);
  });

  it('a harness generation skill reached by a Copilot tool call is charged too', async () => {
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      call += 1;
      modelCalls.push({ tools: 0 });
      const message = call === 1
        ? { content: null, tool_calls: [{ function: { name: 'aiSuggestField', arguments: JSON.stringify({ collection: 'articles', description: 'posts' }) } }] }
        : { content: '[]' };
      return new Response(JSON.stringify({ choices: [{ message }] }), { status: 200 });
    }));
    const res = await chat({ AI_SITE_REQUESTS_PER_HOUR: '1' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { status: string; message?: string } };
    // The Copilot turn spent the only call; the skill it chose is refused before its own call.
    expect(body.data.status).not.toBe('executed');
    expect(JSON.stringify(body.data)).toContain('AI_GENERATION_QUOTA_EXCEEDED');
    expect(modelCalls).toHaveLength(1);
  });

  it('intent compile is charged', async () => {
    const env = { AI_SITE_REQUESTS_PER_HOUR: '0' };
    const res = await app(studioUser(ADMIN)).request('/intents/compile', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ description: 'every post needs a title', collection: 'posts' }),
    }, { ...BASE_ENV, ...env });
    expect(res.status).toBe(429);
    expect(await errorOf(res)).toMatchObject({ code: 'AI_GENERATION_QUOTA_EXCEEDED' });
    expect(modelCalls).toHaveLength(0);
  });

  it('constitution dry-run with an LLM judge: a quota refusal is the response (429 + Retry-After), not an evaluator error', async () => {
    const draft = await new ConstitutionService({ db, siteId: SITE }).createDraft(
      [{ id: 'tone', type: 'llm_judge', blocking: true, description: 'tone', prompt: 'Be polite.' }],
      ADMIN,
    );
    const dryRun = (env: Env) =>
      app(studioUser(ADMIN)).request(`/agent/constitution/${draft.id}/dry-run`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ samples: [{ title: 'hello' }] }),
      }, { ...BASE_ENV, ...env });
    const ok = await dryRun({ AI_SITE_REQUESTS_PER_HOUR: '1' });
    expect(ok.status).toBe(200);
    expect(modelCalls).toHaveLength(1);
    const refused = await dryRun({ AI_SITE_REQUESTS_PER_HOUR: '1' });
    expect(refused.status).toBe(429);
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    expect(await errorOf(refused)).toMatchObject({ code: 'AI_GENERATION_QUOTA_EXCEEDED' });
    expect(modelCalls).toHaveLength(1);
  });

  it('the constitution evaluate path (publish gate, external-action policy) keeps a refusal as a fail-closed error result', async () => {
    const llm = { name: 'openai', model: 'gpt-4o-mini', provider: { chat: async () => { throw new (await import('../../services/generation-quota')).GenerationQuotaError('AI_GENERATION_QUOTA_EXCEEDED', 'over', 60); } } };
    const results = await new ConstitutionService({ db, siteId: SITE, llm: llm as never }).evaluate(
      [{ id: 'tone', type: 'llm_judge', blocking: true, description: 'tone', prompt: 'Be polite.' }],
      { title: 'x' },
    );
    expect(results).toEqual([expect.objectContaining({ status: 'error', blocking: true, message: 'Judge error: over' })]);
  });

  it('the async Copilot worker is charged; a refusal ends the run as an error with the code and does not throw', async () => {
    const env = { ...BASE_ENV, AI_SITE_REQUESTS_PER_HOUR: '1' };
    const [conv] = await db.insert(aiConversations).values({ siteId: SITE, userId: ADMIN, title: 'f3' }).returning();
    await db.insert(aiMessages).values({ conversationId: conv!.id, role: 'user', content: 'hello' });
    const job = async () => {
      const run = await createPendingRun(db, { siteId: SITE, runType: 'ai_chat', input: {} });
      await executeAiChatRun(db, {
        kind: 'ai_chat', siteId: SITE, runId: run.id, conversationId: conv!.id, message: 'hello',
        principal: { type: 'user', siteId: SITE, userId: ADMIN }, userId: ADMIN,
      } as never, undefined, env, cache);
      const [row] = await db.select().from(flowRuns).where(eq(flowRuns.id, run.id));
      return row!;
    };
    expect((await job()).status).toBe('success');
    expect(modelCalls).toHaveLength(1);
    const refused = await job();
    expect(refused.status).toBe('error');
    expect(refused.error).toContain('AI_GENERATION_QUOTA_EXCEEDED');
    expect(refused.output).toMatchObject({ status: 'error', code: 'AI_GENERATION_QUOTA_EXCEEDED' });
    expect(modelCalls).toHaveLength(1);
    expect(await read(`gq:${SITE}:preq:user:${ADMIN}:${hourKey()}`)).toBe(1);
  });

  it('an agent run without a principal is charged to the site only, and a refusal fails the run with the code', async () => {
    const env = { ...BASE_ENV, AI_SITE_REQUESTS_PER_HOUR: '1' };
    const runOnce = async () => {
      const run = await new AgentRunService(db, SITE).ensureRun({ title: 'f3 reconciler-like', status: 'queued' });
      await processAgentRunJob({ db, cache, env } as never, {
        siteId: SITE, goalId: run.goalId, runId: run.runId, skillName: 'aiSuggestField',
        arguments: { collection: 'articles', description: 'posts' }, capabilities: ['schema:read'], principal: null,
      });
      const [row] = await db.select().from(agentRuns).where(eq(agentRuns.id, run.runId));
      return row!;
    };
    const first = await runOnce();
    expect(first.status).not.toBe('failed');
    expect(modelCalls).toHaveLength(1);
    expect(await read(`gq:${SITE}:req:${hourKey()}`)).toBe(1);
    const second = await runOnce();
    expect(second.status).toBe('failed');
    expect(second.error ?? '').toContain('AI_GENERATION_QUOTA_EXCEEDED');
    expect(modelCalls).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Isolation and exemptions
  // ---------------------------------------------------------------------------

  it('decisions and generation have separate counters: exhausting one leaves the other', async () => {
    const generation = new GenerationQuotaLedger(cache, SITE, null, { ...DEFAULT_GENERATION_QUOTA, requestsPerHour: 1 });
    await (await generation.reserve(10)).settle(10);
    await expect(generation.reserve(10)).rejects.toMatchObject({ code: 'AI_GENERATION_QUOTA_EXCEEDED' });
    const decision = new DecisionQuotaLedger(cache, SITE, { ...DEFAULT_DECISION_QUOTA, requestsPerHour: 1 }, 60_000);
    await (await decision.reserve(10)).settle(10);
    await expect(decision.reserve(10)).rejects.toMatchObject({ code: 'DECISION_QUOTA_EXCEEDED' });
    // A decision did not touch the generation counter, nor the other way round.
    expect(await read(`gq:${SITE}:req:${hourKey()}`)).toBe(1);
    expect(await read(`dq:${SITE}:req:${hourKey()}`)).toBe(1);
  });

  it('the Echo provider (no provider configured) is neither charged nor refused', async () => {
    const env = { LLM_PROVIDER: 'echo', OPENAI_API_KEY: '', AI_SITE_REQUESTS_PER_HOUR: '0' };
    cache = { increment: async () => { throw new Error('counter down'); } } as unknown as CacheProvider;
    const res = await chat(env);
    expect(res.status).toBe(200);
    expect(modelCalls).toHaveLength(0);
  });
});
