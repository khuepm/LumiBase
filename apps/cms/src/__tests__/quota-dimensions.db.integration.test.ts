/**
 * Count dimensions (#1113) against real PostgreSQL: sites, seats, hostnames,
 * stored bytes and agent runs.
 *
 * For every dimension:
 *  - a resolver that refuses produces `403` and the shared `LIMIT_EXCEEDED`
 *    body with `dimension`, `limit`, `current` and the resolver's `upgradeUrl`;
 *  - nothing is written after the refusal;
 *  - where MCP can start the same action, its tool result carries the same
 *    `errors` array (GraphQL has no entry point for any of them: see
 *    `quota-dimensions.wiring.test.ts`);
 *  - two concurrent creations at `limit - 1` do not both succeed.
 * A soft-limit warning reaches the response header and refuses nothing.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { eq, inArray } from 'drizzle-orm';
import {
  agentGoals, agentRuns, aiApprovals, files, organizationMembers, organizations, siteDomains, sites, uploadSessions, users,
  type Database,
} from '@lumibase/database';
import {
  ENTITLEMENT_WARNING_HEADER,
  type AuthorizeDecision,
  type AuthorizeRequest,
  type EntitlementResolver,
} from '@lumibase/contracts/platform';
import { MemoryCacheProvider, type RuntimeContext } from '@lumibase/runtime';
import type { AppEnv, AuthPrincipal } from '../env';
import postgres from 'postgres';
import { drizzle } from 'drizzle-orm/postgres-js';
import { schema } from '@lumibase/database';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from './helpers/db-harness';
import { withTenant } from '../middleware/tenant';
import { withAuth } from '../middleware/auth';
import { withSiteMembership } from '../middleware/site-membership';
import { withStudioAccess } from '../middleware/studio-access';
import { withControlPlaneAccessGuard } from '../middleware/control-plane-access-guard';
import { withEntitlementWarnings } from '../middleware/entitlement';
import { appErrorHandler } from '../lib/app-error-handler';
import { orgsRouter } from '../routes/orgs';
import { domainsRouter } from '../routes/domains';
import { filesRouter } from '../routes/files';
import { agentRouter } from '../routes/agent';
import { provisionSite } from '../services/site-provisioning';
import { OrganizationHarness } from '../services/organization-harness';
import { AISecureHarness } from '../services/ai-harness';
import { McpService } from '../services/mcp-service';
import { encodeUploadMetadata } from '../services/files/tus/protocol';
import { MemoryStorage } from '../services/files/__tests__/memory-repo';
import { unlimitedSnapshot } from '../platform/defaults';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';
import { quotaGate, type QuotaGate } from '../platform/quota';
import { tenantSites } from '../platform/quota-usage';

const ORG = 'org_q1113';
const SITE = 'site_q1113_a';
const SITE_B = 'site_q1113_b';
const OWNER = 'usr_q1113_owner';
const MEMBER = 'usr_q1113_member';
const SECRET = 'quota-dimension-integration-test-only-secret';
const UPGRADE = 'https://billing.example.test/upgrade';

/** Limits per dimension; the resolver refuses when `current + amount` exceeds one. */
let limits: Record<string, number> = {};
/** Warn from this much usage on (`current + amount >= warnAt`). */
let warnAt: Record<string, number> = {};
let asked: AuthorizeRequest[] = [];

const resolver: EntitlementResolver<RuntimeContext> = {
  resolve: async (_ctx, organizationId) => unlimitedSnapshot(organizationId),
  authorize: async (_ctx, req): Promise<AuthorizeDecision> => {
    asked.push(req);
    const limit = limits[req.dimension];
    if (limit === undefined) return { allowed: true };
    const used = (req.current ?? 0) + (req.amount ?? 1);
    if (used > limit) {
      return { allowed: false, code: 'LIMIT_EXCEEDED', dimension: req.dimension, limit, retryable: false, upgradeUrl: UPGRADE };
    }
    const threshold = warnAt[req.dimension];
    if (threshold !== undefined && used >= threshold) {
      return { allowed: true, warning: { code: 'LIMIT_APPROACHING', dimension: req.dimension, limit, current: req.current } };
    }
    return { allowed: true };
  },
};

interface DenialJson { errors: unknown[] }

function denial(dimension: string, limit: number, current: number) {
  return { errors: [{ code: 'LIMIT_EXCEEDED', dimension, limit, retryable: false, current, upgradeUrl: UPGRADE }] };
}

describe.skipIf(!hasDbIntegrationUrl)('count dimensions (real PostgreSQL)', () => {
  let db: Database;
  let ownerToken: string;
  let storage: MemoryStorage;

  const queue = {
    enqueued: 0,
    enqueue: async () => { queue.enqueued += 1; },
    supportsQueue: () => true,
    process: () => undefined,
  };

  async function jwt(userId: string) {
    return new SignJWT({ userId, siteId: SITE, tokenVersion: 0 }).setProtectedHeader({ alg: 'HS256' })
      .setAudience('studio').setIssuedAt().setExpirationTime('1h').sign(new TextEncoder().encode(SECRET));
  }

  function orgApp() {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache: new MemoryCacheProvider() } as unknown as RuntimeContext);
      await next();
    });
    app.use('*', withTenant(), withAuth(), withSiteMembership(), withStudioAccess(), withControlPlaneAccessGuard());
    app.use('*', withEntitlementWarnings());
    app.route('/api/v1/orgs', orgsRouter);
    app.onError(appErrorHandler);
    return (path: string, body: unknown) => app.request(`/api/v1${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${ownerToken}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }, { JWT_SECRET: SECRET } as AppEnv['Bindings']);
  }

  const admin: AuthPrincipal = { userId: OWNER, roles: ['admin'], raw: { dev: true } } as unknown as AuthPrincipal;

  function siteApp() {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', SITE);
      c.set('auth', admin);
      c.set('requestId', 'req_q1113');
      c.set('runtime', { cache: new MemoryCacheProvider(), storage, queue } as unknown as RuntimeContext);
      await next();
    });
    app.use('*', withEntitlementWarnings());
    app.route('/api/v1/domains', domainsRouter);
    app.route('/api/v1/files', filesRouter);
    app.route('/api/v1/agent', agentRouter);
    app.onError(appErrorHandler);
    return (path: string, init: RequestInit) => app.request(`/api/v1${path}`, init, {});
  }

  const json = (body: unknown): RequestInit => ({
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

  function mcpGate(): QuotaGate {
    return quotaGate({
      ctx: { runtime: { cache: new MemoryCacheProvider() } as unknown as RuntimeContext, requestId: null },
      surface: 'mcp',
      systemDb: () => db,
      organizationOf: async () => ORG,
    });
  }

  async function cleanup() {
    const orgSites = db.select({ id: sites.id }).from(sites).where(eq(sites.organizationId, ORG));
    await db.delete(agentRuns).where(inArray(agentRuns.siteId, orgSites));
    await db.delete(agentGoals).where(inArray(agentGoals.siteId, orgSites));
    await db.delete(siteDomains).where(inArray(siteDomains.siteId, orgSites));
    await db.delete(files).where(inArray(files.siteId, orgSites));
    await db.delete(uploadSessions).where(inArray(uploadSessions.siteId, orgSites));
    await db.delete(aiApprovals).where(eq(aiApprovals.organizationId, ORG));
    await db.delete(sites).where(eq(sites.organizationId, ORG));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.email, [`${OWNER}@example.test`, `${MEMBER}@example.test`, 'new-q1113@example.test']));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('quota-dimensions');
    ownerToken = await jwt(OWNER);
  });

  beforeEach(async () => {
    await cleanup();
    limits = {};
    warnAt = {};
    asked = [];
    queue.enqueued = 0;
    storage = new MemoryStorage();
    await db.insert(organizations).values({
      id: ORG, slug: ORG, name: 'Quota org',
      settings: { contentOs: { mcp: { allowOrganizationTools: true } } },
    });
    await db.insert(users).values([OWNER, MEMBER].map((id) => ({ id, email: `${id}@example.test`, status: 'active' })));
    await db.insert(organizationMembers).values({ userId: OWNER, organizationId: ORG, role: 'owner' });
    await provisionSite(db, { id: SITE, name: 'Quota site', organizationId: ORG });
    resetPlatformSeamsForTests();
    registerPlatformSeams({ entitlements: resolver });
  });

  afterEach(() => resetPlatformSeamsForTests());
  afterAll(async () => { if (db) await cleanup(); });

  const siteCount = async () => (await db.select({ id: sites.id }).from(sites).where(eq(sites.organizationId, ORG))).length;

  // ─── sites ──────────────────────────────────────────────────────────────────

  describe('sites', () => {
    it('REST: refused with the shared body; no site is written', async () => {
      limits = { sites: 1 };
      const res = await orgApp()(`/orgs/${ORG}/sites`, { slug: SITE_B, name: 'B' });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(denial('sites', 1, 1));
      expect(await siteCount()).toBe(1);
      expect(asked.at(-1)).toMatchObject({ dimension: 'sites', amount: 1, current: 1, surface: 'rest', tenant: { organizationId: ORG } });
    });

    it('MCP: the organization tool is refused with the same errors, before an approval is written', async () => {
      limits = { sites: 1 };
      const rest = (await (await orgApp()(`/orgs/${ORG}/sites`, { slug: SITE_B, name: 'B' })).json()) as DenialJson;
      const harness = new OrganizationHarness({
        db, organizationId: ORG, requester: { type: 'user', userId: OWNER }, env: {} as AppEnv['Bindings'], quota: mcpGate(),
      });
      const response = await new McpService(harness, { organizationId: ORG }).handle(
        { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'org:create_site', arguments: { organizationId: ORG, slug: SITE_B, name: 'B' } } },
        [],
      );
      const result = (response as { result: { isError: boolean; structuredContent: { code: string; errors: unknown } } }).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent.code).toBe('LIMIT_EXCEEDED');
      expect(result.structuredContent.errors).toEqual(rest.errors);
      expect(await db.select().from(aiApprovals).where(eq(aiApprovals.organizationId, ORG))).toHaveLength(0);
    });

    it('two concurrent creations at limit - 1: exactly one succeeds', async () => {
      limits = { sites: 2 };
      const post = orgApp();
      const [a, b] = await Promise.all([
        post(`/orgs/${ORG}/sites`, { slug: 'site_q1113_c1', name: 'C1' }),
        post(`/orgs/${ORG}/sites`, { slug: 'site_q1113_c2', name: 'C2' }),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 403]);
      expect(await siteCount()).toBe(2);
    });

    it('a transfer into an organization at its limit is refused: the site stays where it was', async () => {
      // Without this, an owner of two organizations creates sites in a fresh
      // one (its own limit) and moves them in: the target's limit never applies.
      const OTHER_ORG = 'org_q1113_from';
      const MOVING = 'site_q1113_moving';
      await db.insert(organizations).values({ id: OTHER_ORG, slug: OTHER_ORG, name: 'From org' });
      try {
        await db.insert(organizationMembers).values({ userId: OWNER, organizationId: OTHER_ORG, role: 'owner' });
        await provisionSite(db, { id: MOVING, name: 'Moving', organizationId: OTHER_ORG });
        limits = { sites: 1 };
        const res = await orgApp()(`/orgs/${OTHER_ORG}/sites/${MOVING}/transfer`, { toOrganizationId: ORG });
        expect(res.status).toBe(403);
        expect(await res.json()).toEqual(denial('sites', 1, 1));
        expect(asked.at(-1)).toMatchObject({ dimension: 'sites', current: 1, tenant: { organizationId: ORG } });
        const [moving] = await db.select({ organizationId: sites.organizationId }).from(sites).where(eq(sites.id, MOVING));
        expect(moving!.organizationId).toBe(OTHER_ORG);
      } finally {
        await db.delete(sites).where(eq(sites.id, MOVING));
        await db.delete(organizationMembers).where(eq(organizationMembers.organizationId, OTHER_ORG));
        await db.delete(organizations).where(eq(organizations.id, OTHER_ORG));
      }
    });

    it('a warning at the threshold reaches the header and refuses nothing', async () => {
      limits = { sites: 5 };
      warnAt = { sites: 2 };
      const res = await orgApp()(`/orgs/${ORG}/sites`, { slug: SITE_B, name: 'B' });
      expect(res.status).toBe(201);
      expect(res.headers.get(ENTITLEMENT_WARNING_HEADER)).toBe('sites; code=LIMIT_APPROACHING; limit=5; current=1');
    });
  });

  // ─── seats ──────────────────────────────────────────────────────────────────

  describe('seats', () => {
    it('REST: a new member is refused; neither the member nor the invited account is written', async () => {
      limits = { seats: 1 };
      const res = await orgApp()(`/orgs/${ORG}/members`, { email: 'new-q1113@example.test', role: 'member' });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(denial('seats', 1, 1));
      expect(await db.select().from(organizationMembers).where(eq(organizationMembers.organizationId, ORG))).toHaveLength(1);
      expect(await db.select().from(users).where(eq(users.email, 'new-q1113@example.test'))).toHaveLength(0);
    });

    it('REST: changing an existing member\'s role consumes no seat', async () => {
      await db.insert(organizationMembers).values({ userId: MEMBER, organizationId: ORG, role: 'member' });
      limits = { seats: 2 };
      const res = await orgApp()(`/orgs/${ORG}/members`, { userId: MEMBER, role: 'admin' });
      expect(res.status).toBe(201);
      expect(asked.filter((r) => r.dimension === 'seats')).toHaveLength(0);
    });

    it('MCP: the invite tool is refused with the same errors', async () => {
      limits = { seats: 1 };
      const rest = (await (await orgApp()(`/orgs/${ORG}/members`, { userId: MEMBER, role: 'member' })).json()) as DenialJson;
      const harness = new OrganizationHarness({
        db, organizationId: ORG, requester: { type: 'user', userId: OWNER }, env: {} as AppEnv['Bindings'], quota: mcpGate(),
      });
      const response = await new McpService(harness, { organizationId: ORG }).handle(
        { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'org:invite_org_member', arguments: { organizationId: ORG, userId: MEMBER, role: 'member' } } },
        [],
      );
      const result = (response as { result: { structuredContent: { errors: unknown } } }).result;
      expect(result.structuredContent.errors).toEqual(rest.errors);
    });
  });

  // ─── hostnames ──────────────────────────────────────────────────────────────

  describe('hostnames', () => {
    const hostCount = async () => (await db.select().from(siteDomains).where(eq(siteDomains.siteId, SITE))).length;

    it('REST: refused with the shared body; no hostname is written', async () => {
      limits = { hostnames: 0 };
      const res = await siteApp()('/domains', json({ kind: 'subdomain', hostname: 'qa-1113' }));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(denial('hostnames', 0, 0));
      expect(await hostCount()).toBe(0);
    });

    it('two concurrent creations at limit - 1: exactly one succeeds', async () => {
      limits = { hostnames: 1 };
      const post = siteApp();
      const [a, b] = await Promise.all([
        post('/domains', json({ kind: 'subdomain', hostname: 'qa-1113-a' })),
        post('/domains', json({ kind: 'subdomain', hostname: 'qa-1113-b' })),
      ]);
      expect([a.status, b.status].sort()).toEqual([201, 403]);
      expect(await hostCount()).toBe(1);
    });

    it('a taken hostname is still 409 inside the quota transaction', async () => {
      limits = { hostnames: 10 };
      const post = siteApp();
      expect((await post('/domains', json({ kind: 'subdomain', hostname: 'qa-1113-dup' }))).status).toBe(201);
      const again = await post('/domains', json({ kind: 'subdomain', hostname: 'qa-1113-dup' }));
      expect(again.status).toBe(409);
      expect(((await again.json()) as { errors: Array<{ code: string }> }).errors[0]!.code).toBe('DOMAIN_TAKEN');
    });
  });

  // ─── storage.bytes ──────────────────────────────────────────────────────────

  describe('storage.bytes', () => {
    const tus = (length: number) => ({
      method: 'POST',
      headers: {
        'tus-resumable': '1.0.0',
        'upload-length': String(length),
        'upload-metadata': encodeUploadMetadata({ filename: 'photo.jpg', filetype: 'image/jpeg' }),
      },
    });
    const sessions = async () => (await db.select().from(uploadSessions).where(eq(uploadSessions.siteId, SITE))).length;

    it('TUS creation: refused on the declared length; no session is written', async () => {
      await db.insert(files).values({
        siteId: SITE, filenameDisk: `sites/${SITE}/files/a.jpg`, filenameDownload: 'a.jpg', mime: 'image/jpeg', filesize: 700,
      });
      limits = { 'storage.bytes': 1000 };
      const res = await siteApp()('/files/tus', tus(400));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(denial('storage.bytes', 1000, 700));
      expect(asked.at(-1)).toMatchObject({ dimension: 'storage.bytes', amount: 400, current: 700 });
      expect(await sessions()).toBe(0);
    });

    it('two concurrent TUS creations at limit - 1: the second counts the first as in progress', async () => {
      limits = { 'storage.bytes': 1000 };
      const post = siteApp();
      const [a, b] = await Promise.all([post('/files/tus', tus(600)), post('/files/tus', tus(600))]);
      expect([a.status, b.status].sort()).toEqual([201, 403]);
      expect(await sessions()).toBe(1);
    });
    it('replacing a file\'s bytes asks for the growth: a refused replace leaves the file as it was', async () => {
      // Without this, a 1-byte file registered under the limit is replaced by
      // bytes of any size, over and over: the limit never applies.
      const key = `sites/${SITE}/files/grow.txt`;
      await storage.put(key, Buffer.from('a'));
      const [file] = await db.insert(files).values({
        siteId: SITE, filenameDisk: key, filenameDownload: 'grow.txt', mime: 'text/plain', filesize: 1,
      }).returning();
      limits = { 'storage.bytes': 1000 };
      const res = await siteApp()(`/files/${file!.id}/content`, {
        method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'x'.repeat(2000),
      });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(denial('storage.bytes', 1000, 1));
      expect(asked.at(-1)).toMatchObject({ dimension: 'storage.bytes', amount: 1999, current: 1 });
      const [after] = await db.select().from(files).where(eq(files.id, file!.id));
      expect(after!.filesize).toBe(1);
      expect(after!.version).toBe(file!.version);
    });

    it('a replace that does not grow the file is not asked about', async () => {
      const key = `sites/${SITE}/files/shrink.txt`;
      await storage.put(key, Buffer.from('a'.repeat(50)));
      const [file] = await db.insert(files).values({
        siteId: SITE, filenameDisk: key, filenameDownload: 'shrink.txt', mime: 'text/plain', filesize: 50,
      }).returning();
      limits = { 'storage.bytes': 0 };
      const res = await siteApp()(`/files/${file!.id}/content`, {
        method: 'PUT', headers: { 'content-type': 'text/plain' }, body: 'y'.repeat(10),
      });
      expect(res.status).toBe(200);
      expect(asked.filter((r) => r.dimension === 'storage.bytes')).toHaveLength(0);
    });
  });

  // ─── agent.runs ─────────────────────────────────────────────────────────────

  describe('agent.runs', () => {
    const runs = async () => (await db.select().from(agentRuns).where(eq(agentRuns.siteId, SITE))).length;
    const goals = async () => (await db.select().from(agentGoals).where(eq(agentGoals.siteId, SITE))).length;
    const asyncGoal = (title: string) => json({ title, execution: 'async', task: { skillName: 'listCollections', arguments: {} } });

    it('REST: an async run is refused; neither the goal nor the run is written, nothing is queued', async () => {
      limits = { 'agent.runs': 0 };
      const res = await siteApp()('/agent/goals', asyncGoal('Refused'));
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual(denial('agent.runs', 0, 0));
      expect(await runs()).toBe(0);
      expect(await goals()).toBe(0);
      expect(queue.enqueued).toBe(0);
    });

    it('MCP: a tool call is refused with the same errors and writes no run', async () => {
      limits = { 'agent.runs': 0 };
      const rest = (await (await siteApp()('/agent/goals', asyncGoal('Refused'))).json()) as DenialJson;
      const harness = new AISecureHarness({ db, siteId: SITE, enableAgentHarnessAudit: true, quota: mcpGate() });
      const port = {
        listTools: async () => [],
        execute: (name: string, args: Record<string, unknown>, capabilities: string[]) => harness.execute(name, args, capabilities),
      };
      const response = await new McpService(port).handle(
        { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'askUser', arguments: { question: 'Which tone?' } } },
        ['items:read'],
      );
      const result = (response as { result: { isError: boolean; structuredContent: { code: string; errors: unknown } } }).result;
      expect(result.isError).toBe(true);
      expect(result.structuredContent.code).toBe('LIMIT_EXCEEDED');
      expect(result.structuredContent.errors).toEqual(rest.errors);
      expect(await runs()).toBe(0);
    });

    it('two concurrent async runs at limit - 1: exactly one is queued', async () => {
      limits = { 'agent.runs': 1 };
      const post = siteApp();
      const [a, b] = await Promise.all([post('/agent/goals', asyncGoal('One')), post('/agent/goals', asyncGoal('Two'))]);
      expect([a.status, b.status].sort()).toEqual([202, 403]);
      expect(await runs()).toBe(1);
      expect(await goals()).toBe(1);
    });
  });

  // ─── nothing registered ─────────────────────────────────────────────────────

  it('with no resolver registered: no lock, no count, no transaction, no question', async () => {
    resetPlatformSeamsForTests();
    const statements: string[] = [];
    const client = postgres(dbIntegrationUrl!, { max: 2, onnotice: () => undefined, debug: (_conn, query) => statements.push(query) });
    const recorded = drizzle(client, { schema }) as unknown as Database;
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', recorded);
      c.set('siteId', SITE);
      c.set('auth', admin);
      c.set('runtime', { cache: new MemoryCacheProvider(), storage, queue } as unknown as RuntimeContext);
      await next();
    });
    app.use('*', withEntitlementWarnings());
    app.route('/api/v1/domains', domainsRouter);
    app.route('/api/v1/files', filesRouter);
    app.route('/api/v1/agent', agentRouter);
    app.onError(appErrorHandler);
    try {
      const domain = await app.request('/api/v1/domains', json({ kind: 'subdomain', hostname: 'qa-1113-free' }), {});
      const upload = await app.request('/api/v1/files/tus', {
        method: 'POST',
        headers: { 'tus-resumable': '1.0.0', 'upload-length': '10', 'upload-metadata': encodeUploadMetadata({ filename: 'a.jpg', filetype: 'image/jpeg' }) },
      }, {});
      const run = await app.request('/api/v1/agent/goals', json({ title: 'Free', execution: 'async', task: { skillName: 'listCollections', arguments: {} } }), {});
      expect([domain.status, upload.status, run.status]).toEqual([201, 201, 202]);
      for (const res of [domain, upload, run]) expect(res.headers.get(ENTITLEMENT_WARNING_HEADER)).toBeNull();
      const joined = statements.join('\n').toLowerCase();
      // The recorder saw the writes themselves, so the absences below are real.
      expect(joined).toContain('insert into "lumibase_site_domains"');
      expect(joined).toContain('insert into "lumibase_upload_sessions"');
      expect(joined).toContain('insert into "lumibase_agent_runs"');
      expect(joined).not.toContain('pg_advisory_xact_lock');
      expect(joined).not.toMatch(/\bbegin\b/);
      expect(joined).not.toMatch(/count\(\*\)|\bsum\(/);
      expect(asked).toHaveLength(0);
    } finally {
      await client.end();
    }
  });

  // ─── counting stays inside the tenant ──────────────────────────────────────

  it('counters only see the organization\'s own sites', async () => {
    const OTHER_ORG = 'org_q1113_other';
    const OTHER_SITE = 'site_q1113_other';
    await db.insert(organizations).values({ id: OTHER_ORG, slug: OTHER_ORG, name: 'Other org' });
    try {
      await provisionSite(db, { id: OTHER_SITE, name: 'Other', organizationId: OTHER_ORG });
      await db.insert(siteDomains).values({ siteId: OTHER_SITE, hostname: 'other-q1113.example.test', kind: 'custom', status: 'pending_dns' });
      const own = await db.select({ id: siteDomains.id }).from(siteDomains)
        .where(tenantSites(db, siteDomains.siteId, { siteId: SITE, organizationId: ORG }));
      expect(own).toHaveLength(0);
      limits = { hostnames: 0 };
      const res = await siteApp()('/domains', json({ kind: 'subdomain', hostname: 'qa-1113-own' }));
      expect(await res.json()).toEqual(denial('hostnames', 0, 0));
    } finally {
      await db.delete(siteDomains).where(eq(siteDomains.siteId, OTHER_SITE));
      await db.delete(sites).where(eq(sites.id, OTHER_SITE));
      await db.delete(organizations).where(eq(organizations.id, OTHER_ORG));
    }
  });
});
