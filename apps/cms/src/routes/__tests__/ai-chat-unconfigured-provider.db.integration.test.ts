import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { Database } from '@lumibase/database';
import { approvalFixture } from '../../__tests__/helpers/approval-fixture';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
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

  it('local development without a provider still gets the offline stub', async () => {
    expect((await chat({})).status).toBe(200);
    expect((await chat({ LLM_PROVIDER: '' })).status).toBe(200);
  });
});
