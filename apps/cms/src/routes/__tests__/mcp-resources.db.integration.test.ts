import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { and, eq, inArray } from 'drizzle-orm';
import {
  agentToolCalls,
  agentTools,
  collections,
  fields,
  items,
  organizations,
  permissions,
  policies,
  settings,
  sites,
  userPolicies,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { withTenant } from '../../middleware/tenant';
import { withAuth } from '../../middleware/auth';
import { withSiteMembership } from '../../middleware/site-membership';
import { withStudioAccess } from '../../middleware/studio-access';
import { withControlPlaneAccessGuard } from '../../middleware/control-plane-access-guard';
import { ConstitutionService } from '../../services/constitution-service';
import { CONTENT_OS_SETTINGS_KEY } from '../../services/feature-flags';
import { provisionSite } from '../../services/site-provisioning';
import { mcpRouter } from '../mcp';
import { __setMcpStreamTimingForTests } from '../../services/mcp-stream';

/**
 * #344 — `lumibase://` MCP resources through the REAL middleware chain, the
 * real `/mcp` router and the real AISecureHarness on REAL PostgreSQL.
 *
 * What only a real database can show: the field mask of the caller's own
 * permission bundle, that a resource read and the equivalent `tools/call`
 * return the same bytes, that the read is audited as a governed tool call, and
 * that the site's tool switch turns the resource off too.
 */

const ORG = 'org_344_mcp';
const SITE = 'site_344_mcp';
const OTHER = 'site_344_other';
const ADMIN = 'usr_344_admin';
const READER = 'usr_344_reader';
const NOBODY = 'usr_344_nobody';
const POLICY = 'pol_344_reader';
const CANARY = 'CANARY-344-INTERNAL';
const secret = 'mcp-resources-test-signing-key';
const ENV = { JWT_SECRET: secret } as unknown as AppEnv['Bindings'];

describe.skipIf(!hasDbIntegrationUrl)('#344 MCP resources — real chain, DB integration', { timeout: 180_000 }, () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let tokens: Record<string, string>;
  let postId: string;
  let otherPostId: string;

  const jwt = (userId: string) =>
    new SignJWT({ userId, siteId: SITE, tokenVersion: 0 })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience('studio')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(secret));

  let rpcId = 0;
  async function rpc(user: string, method: string, params?: Record<string, unknown>) {
    const res = await app.request(
      '/api/v1/mcp',
      {
        method: 'POST',
        headers: { authorization: `Bearer ${tokens[user]}`, 'content-type': 'application/json', 'X-Lumi-Site': SITE },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method, ...(params ? { params } : {}) }),
      },
      ENV,
    );
    const text = await res.text();
    expect(res.status, text).toBe(200);
    return JSON.parse(text) as { result?: any; error?: { code: number; message: string } };
  }
  async function read(user: string, uri: string) {
    const res = await rpc(user, 'resources/read', { uri });
    return res.error ? { error: res.error } : { data: JSON.parse(res.result.contents[0].text), raw: res.result.contents[0] };
  }

  async function clean() {
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.id, [ADMIN, READER, NOBODY]));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('mcp-resources');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      c.set('requestId', 'req_344_mcp');
      await next();
    });
    app.use('*', withTenant(), withAuth(), withSiteMembership(), withStudioAccess(), withControlPlaneAccessGuard());
    app.route('/api/v1/mcp', mcpRouter);
  }, 180_000);

  afterAll(async () => {
    if (db) await clean().catch(() => undefined);
  });

  beforeEach(async () => {
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: '344 mcp' });
    await db.insert(users).values([ADMIN, READER, NOBODY].map((id) => ({ id, email: `${id}@example.test`, status: 'active' })));
    const site = await provisionSite(db, { id: SITE, name: '344 mcp', organizationId: ORG });
    await provisionSite(db, { id: OTHER, name: '344 other', organizationId: ORG });
    await db.insert(userSites).values([
      { userId: ADMIN, siteId: SITE, roleId: site.administratorRoleId },
      { userId: READER, siteId: SITE, roleId: site.memberRoleId },
      { userId: NOBODY, siteId: SITE, roleId: site.memberRoleId },
    ]);
    // READER: `posts` only, and only `title`/`body` — `internalNote` is masked.
    await db.insert(policies).values({ id: POLICY, siteId: SITE, name: '344 reader', key: '344-reader', adminAccess: false, appAccess: true });
    await db.insert(permissions).values({ siteId: SITE, policyId: POLICY, collection: 'posts', action: 'read', fields: ['title', 'body'] });
    await db.insert(userPolicies).values({ userId: READER, siteId: SITE, policyId: POLICY });

    const [posts] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning();
    await db.insert(fields).values(
      ['title', 'body', 'internalNote'].map((name) => ({ siteId: SITE, collectionId: posts!.id, name, type: 'string', interface: 'input' })),
    );
    const [post] = await db
      .insert(items)
      .values({ siteId: SITE, collectionId: posts!.id, data: { title: 'Hello', body: 'World', internalNote: CANARY } })
      .returning();
    postId = post!.id;
    const [otherPosts] = await db.insert(collections).values({ siteId: OTHER, name: 'posts', label: 'Posts' }).returning();
    const [otherPost] = await db.insert(items).values({ siteId: OTHER, collectionId: otherPosts!.id, data: { title: 'Other site' } }).returning();
    otherPostId = otherPost!.id;

    for (const siteId of [SITE, OTHER]) {
      await db
        .insert(settings)
        .values({ siteId, key: CONTENT_OS_SETTINGS_KEY, scope: 'site', value: { mcp: true } })
        .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: { mcp: true } } });
    }
    tokens = { [ADMIN]: await jwt(ADMIN), [READER]: await jwt(READER), [NOBODY]: await jwt(NOBODY) };
  }, 180_000);

  it('initialize advertises resources; list and templates follow the caller capabilities', async () => {
    const init = await rpc(ADMIN, 'initialize', { protocolVersion: '2025-06-18' });
    expect(init.result.capabilities.resources).toEqual({ listChanged: true });

    const adminList = (await rpc(ADMIN, 'resources/list')).result.resources.map((r: { uri: string }) => r.uri);
    expect(adminList).toContain(`lumibase://${SITE}/collections/posts/schema`);
    expect(adminList).toContain(`lumibase://${SITE}/constitution/active`);
    const adminTemplates = (await rpc(ADMIN, 'resources/templates/list')).result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate);
    expect(adminTemplates).toEqual([
      `lumibase://${SITE}/collections/{name}/schema`,
      `lumibase://${SITE}/items/{collection}/{id}`,
      `lumibase://${SITE}/constitution/active`,
    ]);

    // READER has items:read only: no schema resources, no schema template.
    const readerList = (await rpc(READER, 'resources/list')).result.resources.map((r: { uri: string }) => r.uri);
    expect(readerList).toEqual([`lumibase://${SITE}/constitution/active`]);
    const readerTemplates = (await rpc(READER, 'resources/templates/list')).result.resourceTemplates.map((t: { uriTemplate: string }) => t.uriTemplate);
    expect(readerTemplates).not.toContain(`lumibase://${SITE}/collections/{name}/schema`);

    // No permissions at all: nothing is offered.
    expect((await rpc(NOBODY, 'resources/list')).result.resources).toEqual([]);
    expect((await rpc(NOBODY, 'resources/templates/list')).result.resourceTemplates).toEqual([]);
  });

  it('collection schema resource returns the definition and fields; needs schema:read', async () => {
    const uri = `lumibase://${SITE}/collections/posts/schema`;
    const admin = await read(ADMIN, uri);
    expect(admin.data.collection).toMatchObject({ name: 'posts', siteId: SITE });
    expect(admin.data.fields.map((f: { name: string }) => f.name).sort()).toEqual(['body', 'internalNote', 'title']);
    expect(admin.raw).toMatchObject({ uri, mimeType: 'application/json' });

    expect((await read(READER, uri)).error).toEqual({ code: -32602, message: `Unknown resource: ${uri}` });
    const missing = `lumibase://${SITE}/collections/nope/schema`;
    expect((await read(ADMIN, missing)).error).toEqual({ code: -32602, message: `Unknown resource: ${missing}` });
  });

  it('item resource is field-masked by the caller permission bundle', async () => {
    const uri = `lumibase://${SITE}/items/posts/${postId}`;
    const admin = await read(ADMIN, uri);
    expect(admin.data.item.data).toEqual({ title: 'Hello', body: 'World', internalNote: CANARY });

    const reader = await read(READER, uri);
    expect(reader.data.item.id).toBe(postId);
    expect(reader.data.item.data).toEqual({ title: 'Hello', body: 'World' });
    expect(JSON.stringify(reader.raw)).not.toContain(CANARY);

    // No read permission, a missing item and another site's item all answer alike.
    for (const [user, target] of [
      [NOBODY, uri],
      [READER, `lumibase://${SITE}/items/posts/does_not_exist`],
      [ADMIN, `lumibase://${SITE}/items/posts/${otherPostId}`],
      [ADMIN, `lumibase://${OTHER}/items/posts/${otherPostId}`],
    ] as const) {
      expect((await read(user, target)).error, `${user} ${target}`).toEqual({ code: -32602, message: `Unknown resource: ${target}` });
    }
  });

  it('a resource read returns the same data as the equivalent tools/call, for the same caller', async () => {
    for (const user of [ADMIN, READER]) {
      const viaResource = await read(user, `lumibase://${SITE}/items/posts/${postId}`);
      const viaTool = await rpc(user, 'tools/call', { name: 'getItem', arguments: { collection: 'posts', id: postId } });
      expect(viaTool.result.structuredContent.status).toBe('executed');
      expect(viaResource.data).toEqual(viaTool.result.structuredContent.data);
    }
    // And a denial is a denial on both: the tool says so, the resource is "unknown".
    const denied = await rpc(NOBODY, 'tools/call', { name: 'getItem', arguments: { collection: 'posts', id: postId } });
    expect(denied.result.isError).toBe(true);
  });

  it('resource reads are audited as governed tool calls', async () => {
    await read(READER, `lumibase://${SITE}/items/posts/${postId}`);
    const calls = await db
      .select({ toolName: agentToolCalls.toolName, status: agentToolCalls.status })
      .from(agentToolCalls)
      .where(and(eq(agentToolCalls.siteId, SITE), eq(agentToolCalls.toolName, 'getItem')));
    expect(calls).toEqual([{ toolName: 'getItem', status: 'executed' }]);
  });

  it('disabling the read tool for the site turns the resource off too', async () => {
    await db.insert(agentTools).values({ siteId: SITE, name: 'getItem', enabled: false, owner: 'db' });
    const uri = `lumibase://${SITE}/items/posts/${postId}`;
    expect((await read(ADMIN, uri)).error).toEqual({ code: -32602, message: `Unknown resource: ${uri}` });
    const tools = (await rpc(ADMIN, 'tools/list')).result.tools.map((t: { name: string }) => t.name);
    expect(tools).not.toContain('getItem');
    expect(tools).toContain('getCollection');
  });

  describe('resource subscriptions on subscriptions/listen (2026-07-28, #1363)', () => {
    const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const SUB = 'io.modelcontextprotocol/subscriptionId';

    /** Opens a listen stream for `user`, runs `during`, closes it, returns its messages. */
    async function listen(user: string, id: string, uris: string[], during: () => Promise<void> = async () => {}) {
      __setMcpStreamTimingForTests({ pollMs: 40, maxMs: 60_000 });
      const done = new AbortController();
      try {
        const res = await app.request('/api/v1/mcp', {
          method: 'POST',
          signal: done.signal,
          headers: {
            authorization: `Bearer ${tokens[user]}`, 'content-type': 'application/json', 'X-Lumi-Site': SITE,
            'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen', accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method: 'subscriptions/listen', params: { _meta: META, notifications: { resourceSubscriptions: uris } } }),
        }, ENV);
        expect(res.status).toBe(200);
        const drained = res.text();
        await pause(300);
        await during();
        await pause(600);
        done.abort();
        return (await drained).split('\n\n').filter((b) => b.startsWith('event: message')).map((b) => JSON.parse(b.slice(b.indexOf('data: ') + 6)));
      } finally {
        __setMcpStreamTimingForTests();
      }
    }
    const setPost = (data: Record<string, unknown>) =>
      db.update(items).set({ data, updatedAt: new Date() }).where(and(eq(items.siteId, SITE), eq(items.id, postId)));

    it('legacy initialize does not advertise resources.subscribe, and resources/subscribe is not served', async () => {
      const legacy = await rpc(ADMIN, 'initialize', { protocolVersion: '2025-06-18' });
      expect(legacy.result.capabilities.resources).toEqual({ listChanged: true });
      expect((await rpc(ADMIN, 'resources/subscribe', { uri: `lumibase://${SITE}/items/posts/${postId}` })).error?.code).toBe(-32601);
    });

    it('agrees only to URIs the caller may read, and reports a visible change with the exact shape', async () => {
      const uri = `lumibase://${SITE}/items/posts/${postId}`;
      const foreign = `lumibase://${OTHER}/items/posts/${otherPostId}`;
      const schema = `lumibase://${SITE}/collections/posts/schema`;
      const messages = await listen(READER, 'sub-r', [uri, foreign, schema, 'https://example.com/x'], async () => {
        await setPost({ title: 'Changed', body: 'World', internalNote: CANARY });
      });
      expect(messages).toEqual([
        // READER has no schema:read, and the other site's URI is not a resource here.
        { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: { resourceSubscriptions: [uri] }, _meta: { [SUB]: 'sub-r' } } },
        { jsonrpc: '2.0', method: 'notifications/resources/updated', params: { uri, _meta: { [SUB]: 'sub-r' } } },
      ]);
    });

    it('a change to a field masked for the caller is not reported to it', async () => {
      const uri = `lumibase://${SITE}/items/posts/${postId}`;
      const reader = await listen(READER, 'sub-m', [uri], async () => {
        await setPost({ title: 'Hello', body: 'World', internalNote: 'CANARY-CHANGED' });
      });
      expect(reader.map((m) => m.method)).toEqual(['notifications/subscriptions/acknowledged']);
      // The admin sees the field, so the same change is reported to it.
      const admin = await listen(ADMIN, 'sub-a', [uri], async () => {
        await setPost({ title: 'Hello', body: 'World', internalNote: 'CANARY-AGAIN' });
      });
      expect(admin.map((m) => m.method)).toEqual(['notifications/subscriptions/acknowledged', 'notifications/resources/updated']);
    });

    it('a caller with no read permission gets an empty acknowledgement and no updates', async () => {
      const uri = `lumibase://${SITE}/items/posts/${postId}`;
      const messages = await listen(NOBODY, 'sub-n', [uri], async () => {
        await setPost({ title: 'Changed again', body: 'World', internalNote: CANARY });
      });
      expect(messages).toEqual([
        { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: {}, _meta: { [SUB]: 'sub-n' } } },
      ]);
    });

    it('switching the read tool off for the site silences the subscription', async () => {
      const uri = `lumibase://${SITE}/items/posts/${postId}`;
      const messages = await listen(ADMIN, 'sub-off', [uri], async () => {
        await db.insert(agentTools).values({ siteId: SITE, name: 'getItem', description: 'Get item', enabled: false, owner: 'db' });
        await pause(200);
        await setPost({ title: 'After switch-off', body: 'World', internalNote: CANARY });
      });
      expect(messages.map((m) => m.method)).toEqual(['notifications/subscriptions/acknowledged']);
    });
  });

  it('active constitution resource carries version and hash, never the evaluators', async () => {
    const uri = `lumibase://${SITE}/constitution/active`;
    expect((await read(READER, uri)).data).toEqual({ active: null });

    const service = new ConstitutionService({ db, siteId: SITE });
    const draft = await service.createDraft(
      [{ id: 'has-title', type: 'rule', severity: 'block', rule: { field: 'title', op: 'not_empty' } }],
      ADMIN,
    );
    await service.activate(draft!.id, ADMIN);

    const active = (await read(READER, uri)).data.active;
    expect(active).toMatchObject({ id: draft!.id, version: draft!.version, hash: draft!.hash });
    expect(Object.keys(active).sort()).toEqual(['activatedAt', 'hash', 'id', 'version']);
    expect((await read(NOBODY, uri)).error?.code).toBe(-32602);
  });
});
