import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { eq } from 'drizzle-orm';
import { aiConversations, aiMessages, flowRuns, type Database } from '@lumibase/database';
import { approvalFixture } from '../../__tests__/helpers/approval-fixture';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { executeAiChatRun } from '../../services/ai-chat-run-worker';
import { createPendingRun } from '../../services/flow-run-service';
import { aiRouter } from '../ai';

/** A misconfigured `LLM_PROVIDER` is an error the Copilot reports, never stub text (B186). */
describe.skipIf(!hasDbIntegrationUrl)('POST /ai/chat without a usable provider — DB integration', () => {
  let db: Database;
  const f = approvalFixture(() => db, 'chat_provider');

  beforeAll(async () => {
    db = await connectDbIntegration('ai-chat-unconfigured-provider');
  });
  beforeEach(f.setup);
  afterAll(async () => {
    if (db) await f.cleanup();
  });

  async function chat(env: Record<string, string>) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', f.SITE);
      c.set('auth', { type: 'user', userId: f.ADMIN, roles: [], raw: {} });
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      await next();
    });
    app.route('/ai', aiRouter);
    const init = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ message: 'hello' }) };
    const res = await app.request('/ai/chat', init, env);
    return { status: res.status, body: await res.text() };
  }

  it.each([
    [{ LLM_PROVIDER: 'opnai' }, 'opnai'],
    [{ LLM_PROVIDER: 'openai' }, 'OPENAI_API_KEY'],
  ])('%j answers 503 and says what is wrong', async (env, named) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { status, body } = await chat(env as Record<string, string>);
    expect(status).toBe(503);
    expect(body).toContain('LLM_NOT_CONFIGURED');
    expect(body).toContain(named);
  });

  // @covers approval-integrity 5.3
  it('a queued message ends its run as an error with the same code and no secret', async () => {
    const env = {
      LLM_PROVIDER: 'anthropic',
      OPENAI_API_KEY: 'secret-of-another-provider',
      JWT_SECRET: 'secret-signing-key',
      ENCRYPTION_KEY: 'secret-encryption-key',
    };
    const [conversation] = await db.insert(aiConversations).values({ siteId: f.SITE, userId: f.ADMIN }).returning();
    await db.insert(aiMessages).values({ conversationId: conversation!.id, role: 'user', content: 'hello' });
    const pending = await createPendingRun(db, { siteId: f.SITE, runType: 'ai_chat', input: { conversationId: conversation!.id } });
    await executeAiChatRun(db, {
      kind: 'ai_chat',
      siteId: f.SITE,
      runId: pending.id,
      conversationId: conversation!.id,
      message: 'hello',
      principal: { type: 'user', siteId: f.SITE, userId: f.ADMIN },
      userId: f.ADMIN,
    }, undefined, env, new MemoryCacheProvider());

    const [run] = await db.select().from(flowRuns).where(eq(flowRuns.id, pending.id));
    expect(run!.status).toBe('error');
    expect(run!.error).toMatch(/^LLM_NOT_CONFIGURED: .*ANTHROPIC_API_KEY/);
    const messages = await db.select().from(aiMessages).where(eq(aiMessages.conversationId, conversation!.id));
    expect(messages.map((message) => message.role), 'no stub reply').toEqual(['user']);
    expect(JSON.stringify([run, messages])).not.toContain('secret-');
  });

  it('local development without a provider still gets the offline stub', async () => {
    expect((await chat({})).status).toBe(200);
    expect((await chat({ LLM_PROVIDER: '' })).status).toBe(200);
  });
});
