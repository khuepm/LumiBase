import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { and, eq, inArray } from 'drizzle-orm';
import { agentRuns, agentTools, collections, organizations, settings, sites, userSites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { withTenant } from '../../middleware/tenant';
import { withAuth } from '../../middleware/auth';
import { withSiteMembership } from '../../middleware/site-membership';
import { withStudioAccess } from '../../middleware/studio-access';
import { withControlPlaneAccessGuard } from '../../middleware/control-plane-access-guard';
import { CONTENT_OS_SETTINGS_KEY } from '../../services/feature-flags';
import { __setMcpStreamTimingForTests, decodeCursor } from '../../services/mcp-stream';
import { provisionSite } from '../../services/site-provisioning';
import { SiteSkillService } from '../../services/site-skill-service';
import { agentRouter } from '../agent';
import { mcpRouter } from '../mcp';

/**
 * #347 — the MCP event stream (`GET /api/v1/mcp`) through the REAL middleware
 * chain, the real router and harness, on REAL PostgreSQL: a registry change
 * becomes `notifications/tools/list_changed`, a parked `tools/call` reports its
 * approval and execution as `notifications/progress` to the caller that made
 * it (and to nobody else), and `Last-Event-ID` resumes.
 *
 * The stream's timing is shortened through its test seam; nothing else is faked.
 */

const ORG = 'org_347_mcp';
const SITE = 'site_347_mcp';
const OTHER = 'site_347_other';
const ADMIN = 'usr_347_admin';
const ADMIN2 = 'usr_347_admin2';
const secret = 'mcp-stream-test-signing-key';
const ENV = { JWT_SECRET: secret } as unknown as AppEnv['Bindings'];

interface StreamEvent {
  id: string;
  message: { method: string; params?: Record<string, any> };
}

describe.skipIf(!hasDbIntegrationUrl)('#347 MCP event stream — real chain, DB integration', { timeout: 180_000 }, () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let tokens: Record<string, string>;

  const jwt = (userId: string) =>
    new SignJWT({ userId, siteId: SITE, tokenVersion: 0 })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience('studio')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(secret));

  const headers = (user: string, extra: Record<string, string> = {}) => ({
    authorization: `Bearer ${tokens[user]}`,
    'X-Lumi-Site': SITE,
    ...extra,
  });

  async function post(path: string, user: string, body: unknown) {
    const res = await app.request(path, { method: 'POST', headers: headers(user, { 'content-type': 'application/json' }), body: JSON.stringify(body) }, ENV);
    const text = await res.text();
    return { status: res.status, json: (text ? JSON.parse(text) : null) as any };
  }
  let rpcId = 0;
  const rpc = (user: string, method: string, params?: Record<string, unknown>) =>
    post('/api/v1/mcp', user, { jsonrpc: '2.0', id: ++rpcId, method, ...(params ? { params } : {}) });

  const open = (user: string, extra: Record<string, string> = {}, signal?: AbortSignal) =>
    app.request('/api/v1/mcp', { method: 'GET', headers: headers(user, { accept: 'text/event-stream', ...extra }), ...(signal ? { signal } : {}) }, ENV);

  /**
   * Opens the stream, runs `during` while it is open, and returns every event
   * it carried until it closed itself (its shortened lifetime).
   */
  async function collect(user: string, options: { lastEventId?: string; during?: () => Promise<void>; signal?: AbortSignal } = {}) {
    const res = await open(user, options.lastEventId ? { 'last-event-id': options.lastEventId } : {}, options.signal);
    expect(res.status, await (res.status === 200 ? Promise.resolve('') : res.clone().text())).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const drained = res.text();
    await options.during?.();
    const text = await drained;
    const events: StreamEvent[] = [];
    let lastId = '';
    for (const block of text.split('\n\n')) {
      const id = /^id: (.+)$/m.exec(block)?.[1];
      if (id) lastId = id;
      const data = /^data: (.+)$/m.exec(block)?.[1];
      if (id && data) events.push({ id, message: JSON.parse(data) });
    }
    return { text, events, lastId };
  }
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  async function clean() {
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.id, [ADMIN, ADMIN2]));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('mcp-stream');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      c.set('requestId', 'req_347_mcp');
      await next();
    });
    app.use('*', withTenant(), withAuth(), withSiteMembership(), withStudioAccess(), withControlPlaneAccessGuard());
    app.route('/api/v1/mcp', mcpRouter);
    app.route('/api/v1/agent', agentRouter);
  }, 180_000);

  afterAll(async () => {
    __setMcpStreamTimingForTests();
    if (db) await clean().catch(() => undefined);
  });

  beforeEach(async () => {
    __setMcpStreamTimingForTests({ pollMs: 40, maxMs: 900 });
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: '347 mcp' });
    await db.insert(users).values([ADMIN, ADMIN2].map((id) => ({ id, email: `${id}@example.test`, status: 'active' })));
    const site = await provisionSite(db, { id: SITE, name: '347 mcp', organizationId: ORG });
    await provisionSite(db, { id: OTHER, name: '347 other', organizationId: ORG });
    await db.insert(userSites).values([ADMIN, ADMIN2].map((userId) => ({ userId, siteId: SITE, roleId: site.administratorRoleId })));
    await db
      .insert(settings)
      .values({ siteId: SITE, key: CONTENT_OS_SETTINGS_KEY, scope: 'site', value: { mcp: true } })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: { mcp: true } } });
    tokens = { [ADMIN]: await jwt(ADMIN), [ADMIN2]: await jwt(ADMIN2) };
  }, 180_000);

  it('is gated like POST: flag, Accept header, authentication', async () => {
    const plain = await app.request('/api/v1/mcp', { method: 'GET', headers: headers(ADMIN) }, ENV);
    expect(plain.status).toBe(406);
    expect(((await plain.json()) as any).errors[0].code).toBe('NOT_ACCEPTABLE');

    const anonymous = await app.request('/api/v1/mcp', { method: 'GET', headers: { accept: 'text/event-stream', 'X-Lumi-Site': SITE } }, ENV);
    expect(anonymous.status).toBe(401);

    await db.update(settings).set({ value: { mcp: false } }).where(and(eq(settings.siteId, SITE), eq(settings.key, CONTENT_OS_SETTINGS_KEY)));
    const off = await open(ADMIN);
    expect(off.status).toBe(404);
    expect(((await off.json()) as any).errors[0].code).toBe('MCP_DISABLED');
  });

  it('initialize advertises tools.listChanged, and a quiet stream only heartbeats', async () => {
    const init = await rpc(ADMIN, 'initialize', { protocolVersion: '2025-06-18' });
    expect(init.json.result.capabilities.tools).toEqual({ listChanged: true });

    const quiet = await collect(ADMIN);
    expect(quiet.events).toEqual([]);
    expect(quiet.text.startsWith('retry: 40\n\n')).toBe(true);
    expect(quiet.text).toContain('event: cursor\nid: 3-');
    expect(decodeCursor(quiet.lastId)).not.toBeNull();
  });

  it('a tool registry change for the site is announced as tools/list_changed', async () => {
    const live = await collect(ADMIN, {
      during: async () => {
        await pause(150);
        await db.insert(agentTools).values({ siteId: SITE, name: 'listItems', description: 'List items', enabled: false, owner: 'db' });
      },
    });
    expect(live.events.map((e) => e.message)).toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }]);
    // The announcement is true: tools/list no longer offers the tool.
    const tools = (await rpc(ADMIN, 'tools/list')).json.result.tools.map((t: { name: string }) => t.name);
    expect(tools).not.toContain('listItems');

    // Another site's registry is not this site's business.
    const unrelated = await collect(ADMIN, {
      during: async () => {
        await pause(150);
        await db.insert(agentTools).values({ siteId: OTHER, name: 'listItems', description: 'x', enabled: false, owner: 'db' });
      },
    });
    expect(unrelated.events).toEqual([]);
  });

  it('a prompt that becomes available to the caller is announced as prompts/list_changed (#345)', async () => {
    const init = await rpc(ADMIN, 'initialize', { protocolVersion: '2025-06-18' });
    expect(init.json.result.capabilities.prompts).toEqual({ listChanged: true });
    const skills = new SiteSkillService({ db, siteId: SITE, actor: { label: 'test' } });
    await skills.create({
      slug: 'stream-brief', name: 'Brief', description: 'Write a brief', riskClass: 'low', priority: 0,
      triggers: [], surfaces: [], tools: [], collections: [], requiredCapabilities: [],
      arguments: [], audience: 'admin', body: 'Write a brief.',
    });
    // A draft is not offered, so creating it is not a list change.
    const draft = await collect(ADMIN, { during: async () => { await pause(150); } });
    expect(draft.events).toEqual([]);
    const live = await collect(ADMIN, {
      during: async () => {
        await pause(150);
        await skills.setStatus('stream-brief', 'active');
      },
    });
    expect(live.events.map((e) => e.message)).toEqual([{ jsonrpc: '2.0', method: 'notifications/prompts/list_changed' }]);
    const listed = (await rpc(ADMIN, 'prompts/list')).json.result.prompts.map((p: { name: string }) => p.name);
    expect(listed).toContain('stream-brief');
  });

  it('2026-07-28 subscriptions/listen: acknowledged first, then only the agreed list changes, tagged with the subscription id', async () => {
    const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    const modernHeaders = (user: string, method: string) => headers(user, {
      'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': method, accept: 'application/json, text/event-stream',
    });
    const discover = await app.request('/api/v1/mcp', {
      method: 'POST', headers: modernHeaders(ADMIN, 'server/discover'),
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: META } }),
    }, ENV);
    const discovered = (await discover.json()) as any;
    expect(discovered.result.capabilities.tools).toEqual({ listChanged: true });
    expect(discovered.result.capabilities.prompts).toEqual({ listChanged: true });
    expect(discovered.result.capabilities.resources).toEqual({ listChanged: true, subscribe: true });

    // The client ends this subscription (the server-side close at its lifetime
    // is covered in mcp-stream.test.ts).
    __setMcpStreamTimingForTests({ pollMs: 40, maxMs: 60_000 });
    const done = new AbortController();
    const res = await app.request('/api/v1/mcp', {
      method: 'POST', headers: modernHeaders(ADMIN, 'subscriptions/listen'), signal: done.signal,
      body: JSON.stringify({ jsonrpc: '2.0', id: 'sub-1', method: 'subscriptions/listen', params: { _meta: META, notifications: { toolsListChanged: true, resourcesListChanged: true } } }),
    }, ENV);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/event-stream; charset=utf-8');
    const drained = res.text();
    await pause(300);
    await db.insert(agentTools).values({ siteId: SITE, name: 'listItems', description: 'List items', enabled: false, owner: 'db' });
    // A prompt change is not agreed to on this subscription: it is never sent.
    await new SiteSkillService({ db, siteId: SITE, actor: { label: 'test' } }).create({
      slug: 'listen-brief', name: 'Brief', description: 'x', riskClass: 'low', priority: 0, triggers: [], surfaces: [], tools: [],
      collections: [], requiredCapabilities: [], arguments: [], audience: 'admin', body: 'x',
    });
    await new SiteSkillService({ db, siteId: SITE, actor: { label: 'test' } }).setStatus('listen-brief', 'active');
    await pause(800);
    done.abort();
    const messages = (await drained).split('\n\n').filter((b) => b.startsWith('event: message')).map((b) => JSON.parse(b.slice(b.indexOf('data: ') + 6)));
    const sub = { 'io.modelcontextprotocol/subscriptionId': 'sub-1' };
    expect(messages[0]).toEqual({ jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: { toolsListChanged: true, resourcesListChanged: true }, _meta: sub } });
    expect(messages.slice(1)).toEqual([{ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: { _meta: sub } }]);
  });

  it('a collection added to the site is announced as resources/list_changed (#1363); another site\'s is not', async () => {
    const init = await rpc(ADMIN, 'initialize', { protocolVersion: '2025-06-18' });
    expect(init.json.result.capabilities.resources).toEqual({ listChanged: true });
    const live = await collect(ADMIN, {
      during: async () => {
        await pause(150);
        await db.insert(collections).values({ siteId: SITE, name: 'stream_resources' });
      },
    });
    expect(live.events.map((e) => e.message)).toEqual([{ jsonrpc: '2.0', method: 'notifications/resources/list_changed' }]);
    // The announcement is true: resources/list now offers the collection's schema.
    const uris = (await rpc(ADMIN, 'resources/list')).json.result.resources.map((r: { uri: string }) => r.uri);
    expect(uris).toContain(`lumibase://${SITE}/collections/stream_resources/schema`);

    const unrelated = await collect(ADMIN, {
      during: async () => {
        await pause(150);
        await db.insert(collections).values({ siteId: OTHER, name: 'stream_resources' });
      },
    });
    expect(unrelated.events).toEqual([]);
  });

  it('2026-07-28 subscriptions/listen announces a resource list change when resourcesListChanged is agreed (#1363)', async () => {
    const META = { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} };
    __setMcpStreamTimingForTests({ pollMs: 40, maxMs: 60_000 });
    const done = new AbortController();
    const res = await app.request('/api/v1/mcp', {
      method: 'POST', signal: done.signal,
      headers: headers(ADMIN, {
        'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen', accept: 'application/json, text/event-stream',
      }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 'res-1', method: 'subscriptions/listen', params: { _meta: META, notifications: { resourcesListChanged: true } } }),
    }, ENV);
    expect(res.status).toBe(200);
    const drained = res.text();
    await pause(300);
    // A tool registry change is not agreed to on this subscription.
    await db.insert(agentTools).values({ siteId: SITE, name: 'listItems', description: 'List items', enabled: false, owner: 'db' });
    await db.insert(collections).values({ siteId: SITE, name: 'listen_resources' });
    await pause(800);
    done.abort();
    const messages = (await drained).split('\n\n').filter((b) => b.startsWith('event: message')).map((b) => JSON.parse(b.slice(b.indexOf('data: ') + 6)));
    const sub = { 'io.modelcontextprotocol/subscriptionId': 'res-1' };
    expect(messages).toEqual([
      { jsonrpc: '2.0', method: 'notifications/subscriptions/acknowledged', params: { notifications: { resourcesListChanged: true }, _meta: sub } },
      { jsonrpc: '2.0', method: 'notifications/resources/list_changed', params: { _meta: sub } },
    ]);
  });

  it('subscriptions/listen keeps the gates: legacy requests and the flag', async () => {
    const legacy = await rpc(ADMIN, 'subscriptions/listen', { notifications: { toolsListChanged: true } });
    expect(legacy.json.error.code).toBe(-32601);
    await db.update(settings).set({ value: { mcp: false } }).where(and(eq(settings.siteId, SITE), eq(settings.key, CONTENT_OS_SETTINGS_KEY)));
    const off = await app.request('/api/v1/mcp', {
      method: 'POST',
      headers: headers(ADMIN, { 'content-type': 'application/json', 'mcp-protocol-version': '2026-07-28', 'mcp-method': 'subscriptions/listen' }),
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'subscriptions/listen', params: { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28' }, notifications: {} } }),
    }, ENV);
    expect(off.status).toBe(404);
  });

  it('Last-Event-ID resumes: a change made while disconnected is reported on reconnect', async () => {
    const first = await collect(ADMIN);
    expect(first.events).toEqual([]);

    // Disconnected. The registry changes twice.
    await db.insert(agentTools).values({ siteId: SITE, name: 'listItems', description: 'List items', enabled: false, owner: 'db' });
    await db.update(agentTools).set({ enabled: true }).where(and(eq(agentTools.siteId, SITE), eq(agentTools.name, 'listItems')));
    await db.insert(agentTools).values({ siteId: SITE, name: 'getItem', description: 'Get item', enabled: false, owner: 'db' });

    const resumed = await collect(ADMIN, { lastEventId: first.lastId });
    expect(resumed.events.map((e) => e.message.method)).toEqual(['notifications/tools/list_changed']);
    // Resuming from the new id is quiet again; a client without an id starts fresh.
    expect((await collect(ADMIN, { lastEventId: resumed.lastId })).events).toEqual([]);
    expect((await collect(ADMIN)).events).toEqual([]);
    // A forged or malformed id is ignored, not an error.
    expect((await collect(ADMIN, { lastEventId: "1-zz'; DROP TABLE x;--" })).events).toEqual([]);
  });

  it('a parked tools/call reports approval and execution as progress — to its caller only', async () => {
    // The stream stays open until the run has finished and one more poll has
    // run, however long the run takes on a loaded machine; then both streams
    // are closed by the client, as a real client would.
    __setMcpStreamTimingForTests({ pollMs: 40, maxMs: 60_000 });
    const done = new AbortController();
    let approvalId = '';
    let runId = '';
    const watcher = collect(ADMIN2, { signal: done.signal }); // another admin, listening at the same time
    const mine = await collect(ADMIN, {
      signal: done.signal,
      during: async () => {
        await pause(100);
        const parked = await rpc(ADMIN, 'tools/call', {
          name: 'createCollection',
          arguments: { name: 'stream_notes' },
          _meta: { progressToken: 'tok-347' },
        });
        const decision = parked.json.result.structuredContent;
        expect(decision.status, JSON.stringify(decision)).toBe('pending_approval');
        approvalId = decision.agentApprovalId;
        runId = decision.runId;
        await pause(300);
        const decided = await post(`/api/v1/agent/approvals/${approvalId}/decide`, ADMIN, { decision: 'approved' });
        expect(decided.status, JSON.stringify(decided.json)).toBe(200);
        for (let waited = 0; waited < 30_000; waited += 50) {
          const [row] = await db.select({ status: agentRuns.status }).from(agentRuns).where(eq(agentRuns.id, runId));
          if (row && ['succeeded', 'failed', 'cancelled'].includes(row.status)) break;
          await pause(50);
        }
        await pause(400);
        done.abort();
      },
    });

    const progress = mine.events.filter((e) => e.message.method === 'notifications/progress').map((e) => e.message.params!);
    expect(progress.length).toBeGreaterThanOrEqual(2);
    for (const params of progress) {
      expect(params['progressToken']).toBe('tok-347');
      expect(params['_meta']['lumibase/run'].runId).toBe(runId);
    }
    // The run is reported as it moves: it may be seen `running` before it is
    // parked (a poll can land between the run's insert and its park), but the
    // park itself is always reported, and so is the end.
    expect(progress.map((p) => p['message'])).toContain('awaiting_approval');
    const last = progress[progress.length - 1]!;
    expect(last['message']).toBe('succeeded');
    expect(last['total']).toBe(last['progress']);
    // `progress` strictly increases, as MCP requires.
    const values = progress.map((p) => p['progress'] as number);
    expect([...values].sort((a, b) => a - b)).toEqual(values);
    expect(new Set(values).size).toBe(values.length);

    // The token and the caller are on the run; the other admin heard nothing about it.
    const [row] = await db.select({ metrics: agentRuns.metrics }).from(agentRuns).where(eq(agentRuns.id, runId));
    expect((row!.metrics as any).mcp).toEqual({ progressToken: 'tok-347', principal: `user:${ADMIN}` });
    expect((await watcher).events.filter((e) => e.message.method === 'notifications/progress')).toEqual([]);

    // Resuming from the first progress event replays the rest of that run.
    const first = mine.events.find((e) => e.message.method === 'notifications/progress')!;
    const replay = await collect(ADMIN, { lastEventId: first.id });
    expect(replay.events.filter((e) => e.message.method === 'notifications/progress').map((e) => e.message.params!['message'])).toContain('succeeded');
    // The run created a collection, so the caller's resource list moved too (#1363).
    expect(mine.events.map((e) => e.message.method)).toContain('notifications/resources/list_changed');
  });

  it('a call without a progress token leaves no watch and reports nothing', async () => {
    const quiet = await collect(ADMIN, {
      during: async () => {
        await pause(100);
        const listed = await rpc(ADMIN, 'tools/call', { name: 'listCollections', arguments: {} });
        expect(listed.json.result.structuredContent.status).toBe('executed');
      },
    });
    expect(quiet.events).toEqual([]);
    const runs = await db.select({ metrics: agentRuns.metrics }).from(agentRuns).where(eq(agentRuns.siteId, SITE));
    expect(runs.every((r) => (r.metrics as any).mcp === undefined)).toBe(true);
  });
});
