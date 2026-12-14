/**
 * Paid model calls need an authorized caller; a signed chat-agent request is
 * processed once.
 *
 * - `POST /ai/chat` used to call the LLM provider before any authorization:
 *   a browser-held credential (publishable API key, frontend session) or a
 *   role with no permission bought one model call (the whole tool catalogue)
 *   per request. Refused now with 403 before the body is read, nothing stored,
 *   on the sync path, before enqueueing, and again in the async worker.
 * - A signed chat-agent webhook request without `X-Lumibase-Delivery` was not
 *   deduplicated, so the same bytes replayed inside the signature window ran
 *   one Copilot turn each. The signed material is now the replay key.
 */
import { MemoryCacheProvider } from '@lumibase/runtime';
import { and, eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  aiConversations,
  aiMessages,
  apiKeys,
  chatEvents,
  flowRuns,
  permissions,
  policies,
  rolePolicies,
  roles,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../env';
import { aiRouter } from '../ai';
import { chatAgentRouter } from '../../modules/chat-agent/admin-routes';
import { chatAgentPublicRouter } from '../../modules/chat-agent/routes';
import { signWebhookRequest } from '../../modules/chat-agent/signatures';
import { executeAiChatRun } from '../../services/ai-chat-run-worker';
import { createPendingRun } from '../../services/flow-run-service';

const SITE = 'site_abuse_regress';
const SUBSCRIBER = 'usr_abuse_subscriber';
const EDITOR = 'usr_abuse_editor';
const ADMIN = 'usr_abuse_admin';
const EMPTY_ROLE = 'role_abuse_empty';
const EDITOR_ROLE = 'role_abuse_editor';
const EDITOR_POLICY = 'pol_abuse_editor';
const ADMIN_ROLE = 'role_abuse_admin';
const PUB_KEY = 'key_abuse_pub';
const ENV = {
  LLM_PROVIDER: 'openai',
  OPENAI_API_KEY: 'sk-test-abuse-not-a-key',
  ENCRYPTION_KEY: Buffer.alloc(32, 9).toString('base64'),
};

describe.skipIf(!hasDbIntegrationUrl)('AI resource abuse — regression', () => {
  let db: Database;
  let modelCalls: Array<{ tools: number }>;

  beforeAll(async () => {
    db = await connectDbIntegration('ai-resource-abuse');
  });

  const cleanup = async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(sql`${users.id} IN (${SUBSCRIBER}, ${EDITOR}, ${ADMIN})`);
  };
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  beforeEach(async () => {
    await cleanup();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'abuse regression',
    });
    await db.insert(users).values([
      { id: SUBSCRIBER, email: 'subscriber-abuse@example.dev' },
      { id: EDITOR, email: 'editor-abuse@example.dev' },
      { id: ADMIN, email: 'admin-abuse@example.dev' },
    ]);
    await db.insert(roles).values([
      { id: EMPTY_ROLE, siteId: SITE, name: 'Subscriber', adminAccess: false, appAccess: false },
      { id: EDITOR_ROLE, siteId: SITE, name: 'Editor', adminAccess: false, appAccess: true },
      { id: ADMIN_ROLE, siteId: SITE, name: 'Admin', adminAccess: true, appAccess: true },
    ]);
    await db.insert(policies).values({ id: EDITOR_POLICY, siteId: SITE, name: 'Editor', key: 'abuse-editor', appAccess: true });
    await db.insert(permissions).values({ siteId: SITE, policyId: EDITOR_POLICY, collection: 'articles', action: 'read', fields: ['*'] });
    await db.insert(rolePolicies).values({ roleId: EDITOR_ROLE, policyId: EDITOR_POLICY });
    await db.insert(userSites).values([
      { userId: SUBSCRIBER, siteId: SITE, roleId: EMPTY_ROLE },
      { userId: EDITOR, siteId: SITE, roleId: EDITOR_ROLE },
      { userId: ADMIN, siteId: SITE, roleId: ADMIN_ROLE },
    ]);
    await db.insert(apiKeys).values({
      id: PUB_KEY, siteId: SITE, name: 'storefront', prefix: 'lbk_pub_abuse001', tokenHash: 'not-a-real-hash-abuse', roleId: EMPTY_ROLE,
    } as typeof apiKeys.$inferInsert);

    modelCalls = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      if (new URL(url).hostname === 'api.openai.com') {
        const body = JSON.parse(String(init.body)) as { tools?: unknown[] };
        modelCalls.push({ tools: body.tools?.length ?? 0 });
        return new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // ---------------------------------------------------------------------------
  // POST /ai/chat
  // ---------------------------------------------------------------------------

  const enqueued: unknown[] = [];
  const fakeQueue = {
    enqueue: async (_queue: string, _name: string, payload: unknown) => {
      enqueued.push(payload);
    },
  };

  function aiApp(auth: AuthPrincipal) {
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('auth', auth);
      c.set('runtime', { queue: fakeQueue, cache: new MemoryCacheProvider() } as never);
      await next();
    });
    hono.route('/ai', aiRouter);
    return hono;
  }

  const chat = (auth: AuthPrincipal, message: string, headers: Record<string, string> = {}) =>
    aiApp(auth).request('/ai/chat', {
      method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ message }),
    }, ENV);

  // Principals exactly as `withAuth` sets them.
  const frontendSession = {
    userId: SUBSCRIBER, isFrontendUser: true, roles: [EMPTY_ROLE], raw: { aud: 'frontend', siteId: SITE },
  } as unknown as AuthPrincipal;
  const publishableKey = {
    type: 'api_key', apiKeyId: PUB_KEY, roleId: EMPTY_ROLE, roles: [],
    apiKey: { id: PUB_KEY, prefix: 'lbk_pub_abuse001' }, raw: { apiKey: { id: PUB_KEY, prefix: 'lbk_pub_abuse001' } },
  } as unknown as AuthPrincipal;
  const studioUser = (userId: string) => ({ type: 'user', userId, roles: [], raw: {} }) as unknown as AuthPrincipal;

  const storedTurns = async () => ({
    conversations: await db.select().from(aiConversations).where(eq(aiConversations.siteId, SITE)),
    messages: await db
      .select({ id: aiMessages.id })
      .from(aiMessages)
      .innerJoin(aiConversations, eq(aiConversations.id, aiMessages.conversationId))
      .where(eq(aiConversations.siteId, SITE)),
  });

  it.each([
    ['a frontend (subscriber) session', () => frontendSession],
    ['a publishable API key', () => publishableKey],
    ['a Studio user whose role grants no permission', () => studioUser(SUBSCRIBER)],
  ])('%s is refused with 403: no model call, nothing stored', async (_label, principal) => {
    for (let i = 0; i < 5; i += 1) {
      const res = await chat(principal(), `burn ${i}`);
      expect(res.status).toBe(403);
      const body = (await res.json()) as { errors: Array<{ code: string }> };
      expect(body.errors[0]!.code).toBe('FORBIDDEN');
    }
    expect(modelCalls).toHaveLength(0);
    const stored = await storedTurns();
    expect(stored.conversations).toHaveLength(0);
    expect(stored.messages).toHaveLength(0);
  });

  it('refuses before the body is read: an invalid body from a refused caller is still 403, not 400', async () => {
    const res = await aiApp(publishableKey).request('/ai/chat', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{not json',
    }, ENV);
    expect(res.status).toBe(403);
  });

  it('refuses a publishable key asking for the async path before anything is enqueued', async () => {
    enqueued.length = 0;
    const res = await chat(publishableKey, 'queue me', { prefer: 'respond-async' });
    expect(res.status).toBe(403);
    expect(enqueued).toHaveLength(0);
    expect(await db.select().from(flowRuns).where(eq(flowRuns.siteId, SITE))).toHaveLength(0);
  });

  it.each([
    ['a Studio admin', ADMIN],
    ['a Studio editor whose role can only read one collection', EDITOR],
  ])('%s still gets one model call per request', async (_label, userId) => {
    for (let i = 0; i < 3; i += 1) {
      const res = await chat(studioUser(userId), `hello ${i}`);
      expect(res.status).toBe(200);
    }
    expect(modelCalls).toHaveLength(3);
    expect(modelCalls.every((call) => call.tools > 0)).toBe(true);
  });

  it('the async worker re-checks at pickup: a queued turn of a refused principal never reaches the model', async () => {
    const run = async (principal: { type: 'api_key'; apiKeyId: string } | { type: 'user'; userId: string }) => {
      const [conversation] = await db.insert(aiConversations).values({ siteId: SITE, title: 'queued' }).returning();
      await db.insert(aiMessages).values({ conversationId: conversation!.id, role: 'user', content: 'queued turn' });
      const pending = await createPendingRun(db, { siteId: SITE, runType: 'ai_chat', input: {} });
      await executeAiChatRun(db, {
        kind: 'ai_chat', siteId: SITE, runId: pending.id, conversationId: conversation!.id, message: 'queued turn',
        principal: { ...principal, siteId: SITE }, userId: principal.type === 'user' ? principal.userId : null,
      }, undefined, ENV, new MemoryCacheProvider());
      const [row] = await db.select().from(flowRuns).where(and(eq(flowRuns.siteId, SITE), eq(flowRuns.id, pending.id)));
      return row!.output as { status?: string; code?: string };
    };

    expect(await run({ type: 'api_key', apiKeyId: PUB_KEY })).toMatchObject({ status: 'denied', code: 'FORBIDDEN' });
    expect(await run({ type: 'user', userId: SUBSCRIBER })).toMatchObject({ status: 'denied', code: 'FORBIDDEN' });
    expect(modelCalls).toHaveLength(0);

    // Positive control: an editor's queued turn still reaches the model (a
    // plain-text answer is recorded as `denied`, without a refusal code).
    expect((await run({ type: 'user', userId: EDITOR })).code).toBeUndefined();
    expect(modelCalls).toHaveLength(1);
  });

  // ---------------------------------------------------------------------------
  // Chat-agent webhook replay
  // ---------------------------------------------------------------------------

  async function webhookBridge() {
    const hono = new Hono<AppEnv>();
    const adminAuth = studioUser(ADMIN);
    hono.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      if (c.req.path.startsWith('/api/v1/chat-agent/integrations')) {
        c.set('siteId', SITE);
        c.set('auth', adminAuth);
      }
      await next();
    });
    hono.route('/api/v1/chat-agent', chatAgentPublicRouter);
    hono.route('/api/v1/chat-agent', chatAgentRouter);
    const json = (path: string, method: string, body: unknown) =>
      hono.request(`/api/v1/chat-agent${path}`, { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }, ENV);

    const installed = (await (await json('/integrations', 'POST', { provider: 'webhook', name: 'bridge' })).json()) as {
      data: { id: string; signingSecret: string };
    };
    expect((await json(`/integrations/${installed.data.id}/links/ext-admin`, 'PUT', { userId: ADMIN })).status).toBe(200);

    const signed = async (text: string, ts = Math.floor(Date.now() / 1000)) => {
      const raw = JSON.stringify({ userId: 'ext-admin', text });
      return { raw, ts, signature: await signWebhookRequest(installed.data.signingSecret, raw, ts) };
    };
    const send = (request: { raw: string; ts: number; signature: string }, extra: Record<string, string> = {}) =>
      hono.request(`/api/v1/chat-agent/webhook/${SITE}/${installed.data.id}/messages`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-lumibase-timestamp': String(request.ts),
          'x-lumibase-signature': request.signature,
          ...extra,
        },
        body: request.raw,
      }, ENV);
    return { signed, send };
  }

  it('a replayed signed webhook request without a delivery id is a 409 duplicate: one model call', async () => {
    const { signed, send } = await webhookBridge();
    const request = await signed('hello');
    expect((await send(request)).status).toBe(200);
    for (let i = 0; i < 7; i += 1) {
      const res = await send(request);
      expect(res.status).toBe(409);
      expect(((await res.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('DUPLICATE_DELIVERY');
    }
    expect(modelCalls).toHaveLength(1);
    expect(await db.select().from(chatEvents).where(eq(chatEvents.siteId, SITE))).toHaveLength(1);
  });

  it('a replay carrying a fresh delivery id each time is still a duplicate', async () => {
    const { signed, send } = await webhookBridge();
    const request = await signed('hello');
    expect((await send(request, { 'x-lumibase-delivery': 'd-original' })).status).toBe(200);
    for (let i = 0; i < 5; i += 1) {
      expect((await send(request, { 'x-lumibase-delivery': `d-forged-${i}` })).status).toBe(409);
    }
    expect((await send(request)).status).toBe(409);
    expect(modelCalls).toHaveLength(1);
  });

  it('a client delivery id still dedupes a retry that was signed again', async () => {
    const { signed, send } = await webhookBridge();
    expect((await send(await signed('retry me', Math.floor(Date.now() / 1000) - 5), { 'x-lumibase-delivery': 'd-1' })).status).toBe(200);
    expect((await send(await signed('retry me'), { 'x-lumibase-delivery': 'd-1' })).status).toBe(409);
    expect(modelCalls).toHaveLength(1);
  });

  it('distinct signed messages are not duplicates', async () => {
    const { signed, send } = await webhookBridge();
    expect((await send(await signed('first'))).status).toBe(200);
    expect((await send(await signed('second'))).status).toBe(200);
    expect((await send(await signed('third'), { 'x-lumibase-delivery': 'd-third' })).status).toBe(200);
    expect(modelCalls).toHaveLength(3);
  });
});
