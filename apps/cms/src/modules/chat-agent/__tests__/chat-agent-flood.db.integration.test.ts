import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';
import { auditLog, roles, sites, userSites, users, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { withChatAgentRateLimit } from '../../../middleware/chat-agent-rate-limit';
import { chatAgentPublicRouter, DEFAULT_CHAT_AGENT_AUDIT_WINDOW_SECONDS, settleChatAgentTasks } from '../routes';
import { chatAgentRouter } from '../admin-routes';
import { ChatIntegrationService } from '../service';
import { signSlackRequest, signWebhookRequest } from '../signatures';

/**
 * Public chat-agent routes under a flood (F5) — REAL PostgreSQL, the real
 * routers and the real per-IP limiter on the same mount as `index.ts`, with
 * the runtime's in-memory counter and rate limiter.
 *
 *  - N bad signatures: still `401` each, but a bounded number of
 *    `chat_agent_signature_rejected` audit rows (first + checkpoints, with a count);
 *  - rotating client IPs does not multiply the rows (aggregated per integration);
 *  - over the per-IP limit: `429 RATE_LIMITED` + `Retry-After` before the
 *    integration is loaded;
 *  - valid Slack and webhook traffic still goes through.
 */

const SITE = 'site_f5_flood';
const ADMIN = 'usr_f5_admin';
const TEAM = 'T0F5TEAM';
const SLACK_SECRET = 'slack-signing-secret-f5-00000000000';
const BASE_ENV = {
  LLM_PROVIDER: 'openai',
  OPENAI_API_KEY: 'sk-test-f5-not-a-key',
  ENCRYPTION_KEY: Buffer.alloc(32, 5).toString('base64'),
};

describe.skipIf(!hasDbIntegrationUrl)('F5 chat-agent signature flood — DB integration', () => {
  let db: Database;
  let cache: MemoryCacheProvider;
  let rateLimiter: MemoryRateLimiter;
  let slackId: string;
  let webhookId: string;
  let webhookSecret: string;

  beforeAll(async () => {
    db = await connectDbIntegration('chat-agent-flood');
  });

  const cleanup = async () => {
    await db.delete(auditLog).where(eq(auditLog.siteId, SITE));
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(eq(users.id, ADMIN));
  };
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  function app(ip: string) {
    const auth = { type: 'user', userId: ADMIN, email: 'f5@example.dev', roles: [], raw: {} } as unknown as AuthPrincipal;
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('db', db);
      if (ip) c.set('ip', ip);
      c.set('runtime', { cache, rateLimiter } as never);
      if (c.req.path.startsWith('/api/v1/chat-agent/integrations')) {
        c.set('siteId', SITE);
        c.set('auth', auth);
      }
      await next();
    });
    // Same mounts as index.ts.
    hono.use('/api/v1/chat-agent/slack/*', withChatAgentRateLimit());
    hono.use('/api/v1/chat-agent/webhook/*', withChatAgentRateLimit());
    hono.route('/api/v1/chat-agent', chatAgentPublicRouter);
    hono.route('/api/v1/chat-agent', chatAgentRouter);
    return hono;
  }

  async function slackChallenge(opts: { ip?: string; secret?: string; env?: Record<string, string> } = {}) {
    const body = JSON.stringify({ type: 'url_verification', challenge: 'f5' });
    const ts = Math.floor(Date.now() / 1000);
    const res = await app(opts.ip ?? '203.0.113.5').request(`/api/v1/chat-agent/slack/${SITE}/${slackId}/events`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-slack-request-timestamp': String(ts),
        'x-slack-signature': await signSlackRequest(opts.secret ?? SLACK_SECRET, body, ts),
      },
      body,
    }, { ...BASE_ENV, ...(opts.env ?? {}) });
    await settleChatAgentTasks();
    return res;
  }

  async function webhookMessage(opts: { ip?: string; secret?: string; env?: Record<string, string> } = {}) {
    const raw = JSON.stringify({ userId: 'unlinked-user', text: 'hello' });
    const ts = Math.floor(Date.now() / 1000);
    return app(opts.ip ?? '203.0.113.9').request(`/api/v1/chat-agent/webhook/${SITE}/${webhookId}/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-lumibase-timestamp': String(ts),
        'x-lumibase-signature': await signWebhookRequest(opts.secret ?? webhookSecret, raw, ts),
      },
      body: raw,
    }, { ...BASE_ENV, ...(opts.env ?? {}) });
  }

  async function rejectionRows() {
    return db
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.siteId, SITE), eq(auditLog.event, 'chat_agent_signature_rejected')));
  }

  beforeEach(async () => {
    // Audit windows are cut on the wall clock. A test that started just before
    // a boundary used to spread its rejections over two windows and count extra
    // rows, so each test runs with the clock held in the middle of a window.
    const windowMs = DEFAULT_CHAT_AGENT_AUDIT_WINDOW_SECONDS * 1000;
    vi.useFakeTimers({ toFake: ['Date'], now: Math.floor(Date.now() / windowMs) * windowMs + windowMs / 2 });
    await cleanup();
    cache = new MemoryCacheProvider();
    rateLimiter = new MemoryRateLimiter();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values({ organizationId: org, id: SITE, name: 'F5' });
    await db.insert(users).values({ id: ADMIN, email: 'f5-admin@example.dev' });
    await db.insert(roles).values({ id: 'role_f5_admin', siteId: SITE, name: 'F5 Admin', adminAccess: true, appAccess: true });
    await db.insert(userSites).values({ userId: ADMIN, siteId: SITE, roleId: 'role_f5_admin' });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true }), { status: 200 })));

    const adminReq = (body: unknown) =>
      app('198.51.100.1').request('/api/v1/chat-agent/integrations', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }, BASE_ENV);
    const slackRes = await adminReq({ provider: 'slack', name: 'F5 Slack', externalId: TEAM, signingSecret: SLACK_SECRET });
    expect(slackRes.status).toBe(201);
    slackId = ((await slackRes.json()) as { data: { id: string } }).data.id;
    const hookRes = await adminReq({ provider: 'webhook', name: 'F5 hook' });
    expect(hookRes.status).toBe(201);
    const hook = ((await hookRes.json()) as { data: { id: string; signingSecret: string } }).data;
    webhookId = hook.id;
    webhookSecret = hook.signingSecret;
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('120 bad Slack signatures: 401 each, but only first + checkpoint audit rows with a count', async () => {
    for (let i = 0; i < 120; i++) {
      const res = await slackChallenge({ secret: 'forged-secret-00000000000000000' });
      expect(res.status).toBe(401);
    }
    const rows = await rejectionRows();
    // n = 1, 10, 100 → three rows for 120 rejections in one window.
    expect(rows).toHaveLength(3);
    const counts = rows
      .map((r) => ((r.metadata as Record<string, unknown>)['rejection'] as { count: number; dedup: string }))
      .sort((a, b) => a.count - b.count);
    expect(counts).toEqual([
      expect.objectContaining({ count: 1, dedup: 'first' }),
      expect.objectContaining({ count: 10, dedup: 'checkpoint' }),
      expect.objectContaining({ count: 100, dedup: 'checkpoint' }),
    ]);
    expect(rows[0]!.metadata).toMatchObject({ integrationId: slackId, provider: 'slack', reason: 'mismatch' });
  });

  it('rotating client IPs does not multiply the rows (aggregated per integration, not per client)', async () => {
    for (let i = 0; i < 50; i++) {
      const res = await webhookMessage({ ip: `192.0.2.${i}`, secret: 'f'.repeat(64) });
      expect(res.status).toBe(401);
    }
    // n = 1, 10 → two rows for 50 rejections from 50 addresses.
    expect(await rejectionRows()).toHaveLength(2);
  });

  it('the IP limiter off and no counter: every rejection is still recorded (never drops evidence)', async () => {
    cache = undefined as unknown as MemoryCacheProvider;
    for (let i = 0; i < 3; i++) {
      expect((await slackChallenge({ secret: 'forged-secret-00000000000000000', env: { LUMIBASE_CHAT_AGENT_RATE_LIMIT: '0' } })).status).toBe(401);
    }
    const rows = await rejectionRows();
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => ((r.metadata as Record<string, unknown>)['rejection'] as { dedup: string }).dedup === 'unbounded')).toBe(true);
  });

  it('over the per-IP limit: 429 RATE_LIMITED + Retry-After, before the integration is read', async () => {
    const getRow = vi.spyOn(ChatIntegrationService.prototype, 'getRow');
    const env = { LUMIBASE_CHAT_AGENT_RATE_LIMIT: '3' };
    for (let i = 0; i < 3; i++) {
      expect((await slackChallenge({ secret: 'forged-secret-00000000000000000', env })).status).toBe(401);
    }
    expect(getRow).toHaveBeenCalledTimes(3);
    const blocked = await slackChallenge({ env });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toMatch(/^\d+$/);
    expect(await blocked.json()).toEqual({ errors: [{ code: 'RATE_LIMITED', message: expect.any(String) }] });
    const blockedHook = await webhookMessage({ ip: '203.0.113.5', env });
    expect(blockedHook.status).toBe(429);
    // No integration lookup (and so no secret decrypt, no audit row) for the refused requests.
    expect(getRow).toHaveBeenCalledTimes(3);
    // Another client IP has its own budget.
    expect((await slackChallenge({ ip: '203.0.113.77', env })).status).toBe(200);
  });

  it.each([
    ['unknown', 'unknown'],
    ['missing', ''],
  ])('client IP %s: the IP limit is skipped (no shared bucket), the audit rows stay bounded', async (_label, ip) => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const env = { LUMIBASE_CHAT_AGENT_RATE_LIMIT: '3' };
    for (let i = 0; i < 25; i++) {
      // Every forged request is still answered 401, never 429: unresolved
      // clients do not share one bucket that junk traffic could fill.
      expect((await slackChallenge({ ip, secret: 'forged-secret-00000000000000000', env })).status).toBe(401);
    }
    // A correctly signed delivery from an unresolved client still goes through.
    expect((await slackChallenge({ ip, env })).status).toBe(200);
    // 25 rejections → rows at 1 and 10 only (aggregated per integration).
    expect(await rejectionRows()).toHaveLength(2);
  });

  it('limiter unavailable: fails open by default, 503 with LUMIBASE_RATE_LIMIT_FAIL_CLOSED=true', async () => {
    rateLimiter = { consume: async () => { throw new Error('down'); } } as unknown as MemoryRateLimiter;
    expect((await slackChallenge()).status).toBe(200);
    const closed = await slackChallenge({ env: { LUMIBASE_RATE_LIMIT_FAIL_CLOSED: 'true' } });
    expect(closed.status).toBe(503);
    expect(await closed.json()).toMatchObject({ errors: [{ code: 'RATE_LIMIT_UNAVAILABLE' }] });
  });

  it('valid Slack and webhook traffic still goes through under the default limit', async () => {
    const challenge = await slackChallenge();
    expect(challenge.status).toBe(200);
    expect(await challenge.json()).toEqual({ challenge: 'f5' });
    expect(challenge.headers.get('x-ratelimit-limit')).toBe('600');
    const hook = await webhookMessage();
    // Correctly signed; the chat user is simply not linked.
    expect(hook.status).toBe(403);
    expect(await hook.json()).toMatchObject({ errors: [{ code: 'USER_NOT_LINKED' }] });
    expect(await rejectionRows()).toHaveLength(0);
  });
});
