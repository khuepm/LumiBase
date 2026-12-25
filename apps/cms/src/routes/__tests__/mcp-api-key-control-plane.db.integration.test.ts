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
  organizations,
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
import { provisionSite } from '../../services/site-provisioning';
import { aiRouter } from '../ai';
import { mcpRouter } from '../mcp';

/**
 * A site API key works on the data plane only, on every transport.
 *
 * REST keeps administration for a signed-in admin or an organization key
 * (`withStudioAccess`, `withControlPlaneAccessGuard`). MCP and Copilot chat
 * authorize tools by capability, and must answer the same way for the same
 * key: `admin:data-plane`, not `admin`.
 *
 * REAL PostgreSQL, the real middleware chain, routers and harness.
 */
const ORG = 'org_mcpkey';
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
  ['listForms', {}, '/forms'],
  ['listFeatures', {}, '/system/feature-catalog'],
];

describe.skipIf(!hasDbIntegrationUrl)('site API key and the control plane — DB integration', { timeout: 180_000 }, () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let tokens: { admin: string; frontend: string; key: string; publishable: string; org: string };

  const jwt = (audience: string) =>
    new SignJWT({ userId: ADMIN, siteId: SITE, tokenVersion: 0 })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(secret));

  type Path = '/mcp' | `/mcp/sites/${string}`;
  type Era = 'legacy' | 'modern';

  async function rpc(token: string, method: string, params: Record<string, unknown>, path: Path = '/mcp', era: Era = 'legacy') {
    const meta = {
      'io.modelcontextprotocol/protocolVersion': '2026-07-28',
      'io.modelcontextprotocol/clientCapabilities': {},
    };
    const name = typeof params['name'] === 'string' ? params['name'] : undefined;
    const res = await app.request(
      `/api/v1${path}`,
      {
        method: 'POST',
        headers: {
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'X-Lumi-Site': SITE,
          ...(era === 'modern' ? { 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, ...(name ? { 'mcp-name': name } : {}) } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: era === 'modern' ? { ...params, _meta: meta } : params }),
      },
      ENV,
    );
    const text = await res.text();
    return { status: res.status, text, body: text ? (JSON.parse(text) as { result?: any; error?: any; errors?: any }) : {} };
  }

  /** The governed status of a tool call; `refused` when the request never reached the harness. */
  async function call(token: string, tool: string, args: Record<string, unknown> = {}, path?: Path, era?: Era) {
    const res = await rpc(token, 'tools/call', { name: tool, arguments: args }, path, era);
    const content = res.body.result?.structuredContent ?? JSON.parse(res.body.result?.content?.[0]?.text ?? 'null');
    return { status: res.status === 200 ? (content?.status as string) : 'refused', text: res.text };
  }

  const rest = async (token: string, path: string) =>
    (await app.request(`/api/v1${path}`, { headers: { authorization: `Bearer ${token}`, 'X-Lumi-Site': SITE } }, ENV)).status;

  async function clean() {
    await db.delete(apiKeys).where(eq(apiKeys.organizationId, ORG));
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(organizations).where(eq(organizations.id, ORG));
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
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'MCP keys' });
    await db.insert(users).values({ id: ADMIN, email: `${ADMIN}@example.test`, status: 'active' });
    const site = await provisionSite(db, { id: SITE, name: 'MCP keys', organizationId: ORG });
    await db.insert(userSites).values({ userId: ADMIN, siteId: SITE, roleId: site.administratorRoleId });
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
    const org = await createPlaintextToken({ scope: 'organization' });
    await db.insert(apiKeys).values([
      { id: 'key_mcpkey_admin', siteId: SITE, name: 'admin key', prefix: key.prefix, tokenHash: key.tokenHash },
      { id: 'key_mcpkey_pub', siteId: SITE, name: 'publishable key', prefix: publishable.prefix, tokenHash: publishable.tokenHash },
      { id: 'key_mcpkey_org', name: 'organization key', scope: 'organization', organizationId: ORG, prefix: org.prefix, tokenHash: org.tokenHash },
    ]);
    // The API refuses an admin role on a publishable key; the row is written
    // directly because the resolver must hold even if that check is bypassed.
    await db.insert(apiKeyRoles).values(
      ['key_mcpkey_admin', 'key_mcpkey_pub'].map((apiKeyId) => ({ siteId: SITE, apiKeyId, roleId: site.administratorRoleId })),
    );
    tokens = { admin: await jwt('studio'), frontend: await jwt('frontend'), key: key.token, publishable: publishable.token, org: org.token };
  }, 180_000);

  it('REST refuses the key on every one of these surfaces and admits the signed-in admin', async () => {
    for (const [, , path] of CONTROL_PLANE_READS) {
      expect([path, await rest(tokens.key, path)]).toEqual([path, 403]);
      expect([path, await rest(tokens.admin, path)]).toEqual([path, 204]);
    }
  });

  it.each([
    ['/mcp', 'legacy'],
    ['/mcp', 'modern'],
    [`/mcp/sites/${SITE}`, 'legacy'],
    [`/mcp/sites/${SITE}`, 'modern'],
  ] as Array<[Path, Era]>)('MCP refuses the same reads to an Administrator site key: %s (%s)', async (path, era) => {
    const seen: Record<string, string> = {};
    for (const [tool, args] of CONTROL_PLANE_READS) {
      const res = await call(tokens.key, tool, args, path, era);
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

  it('leaves a signed-in admin and an organization key exactly as they were', async () => {
    for (const token of [tokens.admin, tokens.org]) {
      const seen: Record<string, string> = {};
      for (const [tool, args] of CONTROL_PLANE_READS) seen[tool] = (await call(token, tool, args)).status;
      expect(seen).toEqual(Object.fromEntries(CONTROL_PLANE_READS.map(([tool]) => [tool, 'executed'])));
    }
  });

  it('refuses the key the tools that decide on the caller themselves', async () => {
    const submissions = await call(tokens.key, 'listFormSubmissions', { form: 'contact' });
    expect(submissions.status).toBe('denied');
    // Refused for the capability, not because forms happen to be off here.
    expect(submissions.text).toContain('Insufficient capabilities');
    for (const [tool, args] of [
      ['listAgentRuns', {}],
      ['getAgentRun', { runId: 'run_mcpkey' }],
      ['getUpgradeStatus', {}],
      ['preflightUpgrade', {}],
    ] as Array<[string, Record<string, unknown>]>) {
      const res = await call(tokens.key, tool, args);
      expect([tool, res.status]).not.toEqual([tool, 'executed']);
      expect([tool, /FORBIDDEN|require an admin|bootstrap admin/.test(res.text)]).toEqual([tool, true]);
    }
  });

  it('keeps the data plane open to an Administrator site key', async () => {
    expect((await call(tokens.key, 'listItems', { collection: 'posts' })).status).toBe('executed');
    expect((await call(tokens.key, 'createItem', { collection: 'posts', data: { title: 'New' } })).status).toBe('executed');
    expect((await call(tokens.key, 'listCollections')).status).toBe('executed');
    expect((await call(tokens.key, 'listRelations')).status).toBe('executed');
    // REST serves `GET /intents` to this key too.
    expect((await call(tokens.key, 'listIntents')).status).toBe('executed');
    const resources = await rpc(tokens.key, 'resources/list', {});
    expect(resources.body.result.resources.map((r: { uri: string }) => r.uri)).toContain(`lumibase://${SITE}/collections/posts/schema`);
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
