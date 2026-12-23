import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { eq, inArray } from 'drizzle-orm';
import {
  aiMessages,
  apiKeyRoles,
  apiKeys,
  collections,
  fields,
  items,
  roles,
  settings,
  sites,
  userSites,
  users,
  webhooks,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { withAuth } from '../../middleware/auth';
import { withControlPlaneAccessGuard } from '../../middleware/control-plane-access-guard';
import { withSiteMembership } from '../../middleware/site-membership';
import { withStudioAccess } from '../../middleware/studio-access';
import { withTenant } from '../../middleware/tenant';
import { createPlaintextToken } from '../../services/api-key-token';
import { CONTENT_OS_SETTINGS_KEY } from '../../services/feature-flags';
import { aiRouter } from '../ai';
import { mcpRouter } from '../mcp';

/**
 * A site API key works on the data plane only, on every transport.
 *
 * REST keeps administration for a signed-in admin
 * (`withStudioAccess`, `withControlPlaneAccessGuard`). MCP and Copilot chat
 * authorize tools by capability, and must answer the same way for the same
 * key: `admin:data-plane`, not `admin`.
 *
 * REAL PostgreSQL, the real middleware chain, routers and harness.
 */
const ROLE = 'role_mcpkey_admin';
const SITE = 'site_mcpkey';
const ADMIN = 'usr_mcpkey_admin';
const WEBHOOK_SECRET = 'CANARY-webhook-signing-secret';
const secret = 'mcp-api-key-control-plane-test-key';
const ENV = {
  JWT_SECRET: secret,
  LLM_PROVIDER: 'openai',
  OPENAI_API_KEY: 'test-only',
} as unknown as AppEnv['Bindings'];

/** Control-plane read → the REST route that refuses the same key. */
const CONTROL_PLANE_READS: Array<[tool: string, args: Record<string, unknown>, restPath: string]> = [
  ['listUsers', {}, '/users'],
  ['listRoles', {}, '/roles'],
  ['listPolicies', {}, '/policies'],
  ['listApiKeys', {}, '/api-keys'],
  ['listTeams', {}, '/teams'],
  ['listSettings', {}, '/settings'],
  ['listWebhooks', {}, '/webhooks'],
  ['listTranslations', {}, '/translations'],
  ['listExtensions', {}, '/extensions'],
  ['listFlows', {}, '/flows'],
  ['listCdcSubscriptions', {}, '/cdc/subscriptions'],
];

describe.skipIf(!hasDbIntegrationUrl)('site API key and the control plane — DB integration', { timeout: 180_000 }, () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let tokens: { admin: string; frontend: string; key: string; publishable: string };

  const jwt = (audience: string) =>
    new SignJWT({ userId: ADMIN, siteId: SITE, tokenVersion: 0 })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(secret));

  async function rpc(token: string, method: string, params: Record<string, unknown>) {
    const res = await app.request(
      '/api/v1/mcp',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'X-Lumi-Site': SITE },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      },
      ENV,
    );
    const text = await res.text();
    return { status: res.status, text, body: text ? (JSON.parse(text) as { result?: any; error?: any; errors?: any }) : {} };
  }

  /** The governed status of a tool call; `refused` when the request never reached the harness. */
  async function call(token: string, tool: string, args: Record<string, unknown> = {}) {
    const res = await rpc(token, 'tools/call', { name: tool, arguments: args });
    const content = res.body.result?.structuredContent ?? JSON.parse(res.body.result?.content?.[0]?.text ?? 'null');
    return { status: res.status === 200 ? (content?.status as string) : 'refused', text: res.text };
  }

  const rest = async (token: string, path: string) =>
    (await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}`, 'X-Lumi-Site': SITE } }, ENV)).status;

  async function clean() {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(inArray(users.id, [ADMIN]));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('mcp-api-key-control-plane');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      c.set('requestId', 'req_mcpkey');
      await next();
    });
    app.use('*', withTenant(), withAuth(), withSiteMembership(), withStudioAccess(), withControlPlaneAccessGuard());
    app.route('/api/v1/mcp', mcpRouter);
    app.route('/api/v1/ai', aiRouter);
    // Whatever gets past the guards answers 204: only the walls are under test.
    app.all('/api/v1/*', (c) => c.body(null, 204));
  }, 180_000);

  afterEach(() => vi.unstubAllGlobals());
  afterAll(async () => {
    if (db) await clean().catch(() => undefined);
  });

  beforeEach(async () => {
    await clean();
    await db.insert(users).values({ id: ADMIN, email: `${ADMIN}@example.test`, status: 'active' });
    await db.insert(sites).values({ id: SITE, name: 'MCP keys' });
    await db.insert(roles).values({ id: ROLE, siteId: SITE, name: 'Administrator', adminAccess: true, appAccess: true });
    await db.insert(userSites).values({ userId: ADMIN, siteId: SITE, roleId: ROLE });
    await db
      .insert(settings)
      .values({ siteId: SITE, key: CONTENT_OS_SETTINGS_KEY, scope: 'site', value: { mcp: true } })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: { mcp: true } } });
    await db.insert(webhooks).values({
      siteId: SITE, name: 'orders', url: 'https://hooks.example.test/orders', actions: ['items.create'], secret: WEBHOOK_SECRET,
    });
    const [posts] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning();
    await db.insert(fields).values({ siteId: SITE, collectionId: posts!.id, name: 'title', type: 'string', interface: 'input' });
    await db.insert(items).values({ siteId: SITE, collectionId: posts!.id, data: { title: 'Hello' } });

    const key = await createPlaintextToken();
    const publishable = await createPlaintextToken({ publishable: true });
    await db.insert(apiKeys).values([
      { id: 'key_mcpkey_admin', siteId: SITE, name: 'admin key', prefix: key.prefix, tokenHash: key.tokenHash },
      { id: 'key_mcpkey_pub', siteId: SITE, name: 'publishable key', prefix: publishable.prefix, tokenHash: publishable.tokenHash },
    ]);
    // The API refuses an admin role on a publishable key; the row is written
    // directly because the resolver must hold even if that check is bypassed.
    await db.insert(apiKeyRoles).values(
      ['key_mcpkey_admin', 'key_mcpkey_pub'].map((apiKeyId) => ({ siteId: SITE, apiKeyId, roleId: ROLE })),
    );
    tokens = { admin: await jwt('studio'), frontend: await jwt('frontend'), key: key.token, publishable: publishable.token };
  }, 180_000);

  it('REST refuses the key on every one of these surfaces and admits the signed-in admin', async () => {
    for (const [, , path] of CONTROL_PLANE_READS) {
      expect([path, await rest(tokens.key, path)]).toEqual([path, 403]);
      expect([path, await rest(tokens.admin, path)]).toEqual([path, 204]);
    }
  });

  it('MCP refuses the same reads to an Administrator site key', async () => {
    const seen: Record<string, string> = {};
    for (const [tool, args] of CONTROL_PLANE_READS) {
      const res = await call(tokens.key, tool, args);
      seen[tool] = res.status;
      expect(res.text).not.toContain(WEBHOOK_SECRET);
    }
    expect(seen).toEqual(Object.fromEntries(CONTROL_PLANE_READS.map(([tool]) => [tool, 'denied'])));
  });

  it('refuses a publishable key and a frontend session that carry an admin role', async () => {
    for (const token of [tokens.publishable, tokens.frontend]) {
      for (const [tool, args] of CONTROL_PLANE_READS) {
        expect([tool, ['denied', 'refused']]).toEqual([tool, expect.arrayContaining([(await call(token, tool, args)).status])]);
      }
    }
    // A frontend session is a subscriber login: no control-plane writes either.
    expect((await call(tokens.frontend, 'createRole', { name: 'x' })).status).toBe('refused');
  });

  it('leaves a signed-in admin exactly as they were', async () => {
    const seen: Record<string, string> = {};
    for (const [tool, args] of CONTROL_PLANE_READS) seen[tool] = (await call(tokens.admin, tool, args)).status;
    expect(seen).toEqual(Object.fromEntries(CONTROL_PLANE_READS.map(([tool]) => [tool, 'executed'])));
  });

  it('keeps the data plane open to an Administrator site key', async () => {
    expect((await call(tokens.key, 'listItems', { collection: 'posts' })).status).toBe('executed');
    expect((await call(tokens.key, 'createItem', { collection: 'posts', data: { title: 'New' } })).status).toBe('executed');
    expect((await call(tokens.key, 'listCollections')).status).toBe('executed');
    expect((await call(tokens.key, 'listRelations')).status).toBe('executed');
    // REST serves `GET /intents` to this key too.
    expect((await call(tokens.key, 'listIntents')).status).toBe('executed');
  });

  it('Copilot chat does not run a control-plane read for the key either', async () => {
    const reply = {
      choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'listExtensions', arguments: '{}' } }] }, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    };
    const realFetch = globalThis.fetch;
    vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
      String(input instanceof Request ? input.url : input).includes('openai')
        ? new Response(JSON.stringify(reply), { status: 200, headers: { 'content-type': 'application/json' } })
        : realFetch(input, init));
    const chat = async (token: string) => {
      const res = await app.request('/api/v1/ai/chat', {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'X-Lumi-Site': SITE },
        body: JSON.stringify({ message: 'which extensions are installed?' }),
      }, ENV);
      return { status: res.status, body: (await res.json()) as { data?: { status?: string } } };
    };
    expect((await chat(tokens.admin)).body.data?.status).toBe('executed');
    expect((await chat(tokens.key)).body.data?.status).toBe('denied');
    await db.delete(aiMessages);
  });
});
