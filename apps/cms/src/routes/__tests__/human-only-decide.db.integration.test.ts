import { MemoryCacheProvider } from '@lumibase/runtime';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import {
  agentApprovals,
  agentAutonomyGrants,
  agentRuns,
  agentToolCalls,
  aiApprovals,
  apiKeys,
  collections,
  fields,
  items,
  organizations,
  roles,
  settings,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../env';
import { AgentRunService } from '../../services/agent-run-service';
import { AISecureHarness } from '../../services/ai-harness';
import { agentRouter } from '../agent';
import { aiRouter } from '../ai';

/**
 * Who may decide a human-only approval, through the REAL decide routes and the
 * real capability resolver on PostgreSQL.
 */

const SITE = 'site_human_only_dec';
const OTHER = 'site_human_only_dec_b';
const ADMIN = 'usr_human_only_dec';
const ORG_KEY = 'key_human_only_org';
const SITE_KEY = 'key_human_only_site';

type Reply = { status: number; body: { data?: Record<string, unknown>; errors?: Array<{ code: string }> } };

describe.skipIf(!hasDbIntegrationUrl)('human-only approval decisions — DB integration', () => {
  let db: Database;

  const admin: AuthPrincipal = { userId: ADMIN, roles: [], raw: {} };
  const orgKey: AuthPrincipal = {
    type: 'api_key', apiKeyId: ORG_KEY, apiKey: { id: ORG_KEY, scope: 'organization', prefix: 'lbo_hum' }, roles: [], raw: {},
  };
  /** Not a person, but it carries a user id, so `decided_by` can be recorded. */
  const delegated: AuthPrincipal = { ...admin, delegatedBy: 'chat-agent:webhook' };
  /** A session from a trusted external issuer's JWT: a person as far as anyone can tell. */
  const external: AuthPrincipal = { ...admin, externalIssuer: 'https://idp.invalid' };
  const impersonated: AuthPrincipal = { ...admin, raw: { act: { sub: 'support' } } };
  /** An end user of the site's own frontend, not a member of its staff. */
  const frontend: AuthPrincipal = { ...admin, isFrontendUser: true };
  const siteKey: AuthPrincipal = {
    type: 'api_key', apiKeyId: SITE_KEY, apiKey: { id: SITE_KEY, scope: 'site', prefix: 'lbk_hum' }, roles: [], raw: {},
  };

  const cleanup = async () => {
    await db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
    await db.delete(apiKeys).where(eq(apiKeys.id, ORG_KEY));
    await db.delete(users).where(eq(users.id, ADMIN));
  };
  beforeAll(async () => {
    db = await connectDbIntegration('human-only-decide');
  });
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  beforeEach(async () => {
    await cleanup();
    const [org] = await db.select().from(organizations).where(eq(organizations.slug, 'default'));
    await db.insert(sites).values([
      { organizationId: org!.id, id: SITE, name: 'A' },
      { organizationId: org!.id, id: OTHER, name: 'B' },
    ]);
    await db.insert(users).values({ id: ADMIN, email: 'human-only-dec@example.dev' });
    for (const siteId of [SITE, OTHER]) {
      const [role] = await db.select().from(roles).where(and(eq(roles.siteId, siteId), eq(roles.systemKey, 'administrator')));
      const roleId = role?.id ?? `role_${siteId}`;
      if (!role) {
        await db.insert(roles).values({ id: roleId, siteId, name: 'Administrator', systemKey: 'administrator', adminAccess: true, appAccess: true });
      }
      await db.insert(userSites).values({ userId: ADMIN, siteId, roleId });
    }
    await db.insert(apiKeys).values([
      { id: ORG_KEY, siteId: null, organizationId: org!.id, scope: 'organization', name: 'org', prefix: 'lbo_hum', tokenHash: 'fixture-org' },
      { id: SITE_KEY, siteId: SITE, name: 'site', prefix: 'lbk_hum', tokenHash: 'fixture-site' },
    ]);
  });

  async function post(auth: AuthPrincipal, path: string, body: unknown, siteId = SITE): Promise<Reply> {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('auth', auth);
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      await next();
    });
    app.route('/agent', agentRouter);
    app.route('/ai', aiRouter);
    const res = await app.request(path, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
    }, {});
    return { status: res.status, body: (await res.json()) as Reply['body'] };
  }

  async function park(skill: string, args: Record<string, unknown>, siteId = SITE) {
    const result = await new AISecureHarness({ db, siteId, enableAgentHarnessAudit: true }).execute(skill, args, ['admin'], 'fixture', {
      agentName: 'human-only-agent',
      requestedByPrincipal: { kind: 'principal', ref: { type: 'user', siteId, userId: ADMIN } },
    });
    expect(result.status, JSON.stringify(result)).toBe('pending_approval');
    return { agentId: result.agentApprovalId!, legacyId: result.approvalId!, runId: result.runId! };
  }
  const parkKey = (siteId = SITE) => park('createApiKey', { name: 'minted-by-agent' }, siteId);
  /** An ordinary approval: an item update from title `a` to `b`. */
  async function parkUpdate() {
    const [posts] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning();
    await db.insert(fields).values({ siteId: SITE, collectionId: posts!.id, name: 'title', type: 'string', interface: 'input' });
    const [item] = await db.insert(items).values({ siteId: SITE, collectionId: posts!.id, status: 'published', data: { title: 'a' } }).returning();
    const parked = await park('updateItem', { collection: 'posts', id: item!.id, data: { title: 'b' } });
    const title = async () => ((await db.select().from(items).where(eq(items.id, item!.id)))[0]!.data as { title: string }).title;
    return { parked, title };
  }
  const minted = () => db.select().from(apiKeys).where(eq(apiKeys.name, 'minted-by-agent'));

  const ROUTES = [
    { route: '/agent', path: (p: { agentId: string; legacyId: string }) => `/agent/approvals/${p.agentId}/decide` },
    { route: '/ai', path: (p: { agentId: string; legacyId: string }) => `/ai/approvals/${p.legacyId}/decide` },
  ];

  const NOT_A_PERSON = 'HUMAN_APPROVAL_REQUIRED';
  const REFUSED: Array<{ label: string; auth: AuthPrincipal; code: string }> = [
    { label: 'an organization API key', auth: orgKey, code: NOT_A_PERSON },
    { label: 'an MCP OAuth token', auth: { ...admin, oauth: { issuer: 'https://idp.invalid', resource: 'r', scopes: [] } }, code: NOT_A_PERSON },
    { label: 'an identity asserted by another system', auth: delegated, code: NOT_A_PERSON },
    { label: 'a session acting as another user', auth: impersonated, code: NOT_A_PERSON },
    { label: 'a session from an external issuer', auth: external, code: NOT_A_PERSON },
    // Has no administration right at all, whatever role the account holds, so it is refused before the question of who decides.
    { label: 'an end-user session of the site frontend', auth: frontend, code: 'FORBIDDEN' },
  ];

  describe.each(ROUTES)('$route route', ({ path }) => {
    // @covers approval-integrity 1.7
    it.each(REFUSED)('refuses $label, changes nothing, and a person can still approve', async ({ auth, code }) => {
      const parked = await parkKey();
      const [before] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, parked.agentId));

      const refused = await post(auth, path(parked), { decision: 'approved' });
      expect(refused).toMatchObject({ status: 403, body: { errors: [{ code }] } });

      expect((await db.select().from(agentApprovals).where(eq(agentApprovals.id, parked.agentId)))[0]).toEqual(before);
      expect((await db.select().from(agentRuns).where(eq(agentRuns.id, parked.runId)))[0]!.status).toBe('awaiting_approval');
      expect(await db.select().from(agentToolCalls).where(eq(agentToolCalls.runId, parked.runId))).toHaveLength(1);
      expect(await minted()).toHaveLength(0);

      const approved = await post(admin, path(parked), { decision: 'approved' });
      expect(approved.status, JSON.stringify(approved.body)).toBe(200);
      expect(await minted()).toHaveLength(1);
      expect((await post(admin, path(parked), { decision: 'approved' })).status).not.toBe(200);
      expect(await minted()).toHaveLength(1);
    });

    it('refuses a site API key before the question of who decides', async () => {
      const parked = await parkKey();
      expect(await post(siteKey, path(parked), { decision: 'approved' })).toMatchObject({
        status: 403, body: { errors: [{ code: 'FORBIDDEN' }] },
      });
      expect(await minted()).toHaveLength(0);
    });

    // @covers approval-integrity 1.7
    it.each([
      { label: 'authentication without a user', auth: { roles: ['admin'], raw: {} } as AuthPrincipal },
      { label: 'no authentication at all', auth: undefined as unknown as AuthPrincipal },
    ])('refuses $label for lack of the capability, changes nothing, and a person can still approve', async ({ auth }) => {
      const parked = await parkKey();
      const [before] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, parked.agentId));
      expect(before!.status).toBe('pending');

      expect(await post(auth, path(parked), { decision: 'approved' })).toMatchObject({
        status: 403, body: { errors: [{ code: 'FORBIDDEN' }] },
      });

      expect((await db.select().from(agentApprovals).where(eq(agentApprovals.id, parked.agentId)))[0]).toEqual(before);
      expect((await db.select().from(aiApprovals).where(eq(aiApprovals.id, parked.legacyId)))[0]).toMatchObject({ status: 'pending', decidedBy: null });
      expect((await db.select().from(agentRuns).where(eq(agentRuns.id, parked.runId)))[0]!.status).toBe('awaiting_approval');
      expect(await db.select().from(agentToolCalls).where(eq(agentToolCalls.runId, parked.runId))).toHaveLength(1);
      expect(await minted()).toHaveLength(0);

      expect((await post(admin, path(parked), { decision: 'approved' })).status).toBe(200);
      expect(await minted()).toHaveLength(1);
    });

    it('holds for a row parked before the policy was stamped', async () => {
      const parked = await parkKey();
      await db.update(agentApprovals).set({ approvalPolicy: 'before_execute' }).where(eq(agentApprovals.id, parked.agentId));
      expect(await post(orgKey, path(parked), { decision: 'approved' })).toMatchObject({
        status: 403, body: { errors: [{ code: 'HUMAN_APPROVAL_REQUIRED' }] },
      });
      expect(await minted()).toHaveLength(0);
    });

    it('lets a non-human decider reject, which runs nothing', async () => {
      const parked = await parkKey();
      expect((await post(delegated, path(parked), { decision: 'rejected' })).status).toBe(200);
      expect((await db.select().from(aiApprovals).where(eq(aiApprovals.id, parked.legacyId)))[0]!.status).toBe('rejected');
      expect(await minted()).toHaveLength(0);
    });

    it.each(['approved', 'rejected'])('an API key decides no approval, ordinary or not: %s', async (decision) => {
      const { parked, title } = await parkUpdate();
      for (const target of [parked, await parkKey()]) {
        const [before] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, target.agentId));
        expect(await post(orgKey, path(target), { decision })).toMatchObject({
          status: 403, body: { errors: [{ code: 'HUMAN_APPROVAL_REQUIRED' }] },
        });
        expect((await db.select().from(agentApprovals).where(eq(agentApprovals.id, target.agentId)))[0]).toEqual(before);
        expect((await db.select().from(aiApprovals).where(eq(aiApprovals.id, target.legacyId)))[0]).toMatchObject({ status: 'pending', decidedBy: null });
        expect((await db.select().from(agentRuns).where(eq(agentRuns.id, target.runId)))[0]!.status).toBe('awaiting_approval');
        expect(await db.select().from(agentToolCalls).where(eq(agentToolCalls.runId, target.runId))).toHaveLength(1);
      }
      expect(await title()).toBe('a');
      expect(await minted()).toHaveLength(0);
    });

    it.each([
      { label: 'an asserted identity', auth: delegated },
      { label: 'an external issuer session', auth: external },
    ])('control: $label still approves an ordinary action', async ({ auth }) => {
      const { parked, title } = await parkUpdate();
      const reply = await post(auth, path(parked), { decision: 'approved' });
      expect(reply.status, JSON.stringify(reply.body)).toBe(200);
      expect(await title()).toBe('b');
    });

    it('another site cannot reach the approval, whoever asks', async () => {
      const parked = await parkKey(OTHER);
      for (const auth of [admin, orgKey]) {
        const reply = await post(auth, path(parked), { decision: 'approved' });
        // The legacy route answers 403 for an unknown id; neither says it exists.
        expect([403, 404]).toContain(reply.status);
        expect(reply.body.errors![0]!.code).not.toBe('HUMAN_APPROVAL_REQUIRED');
      }
      expect((await db.select().from(agentApprovals).where(eq(agentApprovals.id, parked.agentId)))[0]!.status).toBe('pending');
      expect(await minted()).toHaveLength(0);
    });
  });

  it('a promotion is decided only by a user signed in to LumiBase', async () => {
    const run = await new AgentRunService(db, SITE).ensureRun({ title: 'promotion' });
    await db.update(agentRuns)
      .set({ metrics: { promotion: { agentRole: 'writer', capability: 'items:write', fromLevel: 2, targetLevel: 3, evidence: {} } } })
      .where(eq(agentRuns.id, run.runId));
    const [proposal] = await db.insert(agentApprovals).values({
      siteId: SITE, runId: run.runId, subjectType: 'autonomy_grant', subjectId: 'writer|items:write', kind: 'promotion', approvalPolicy: 'before_commit',
    }).returning();
    const path = `/agent/autonomy/promotions/${proposal!.id}/decide`;
    const grants = () => db.select().from(agentAutonomyGrants).where(eq(agentAutonomyGrants.siteId, SITE));

    for (const { label, auth, code } of REFUSED) {
      const refused = await post(auth, path, { decision: 'approved' });
      expect(refused, label).toMatchObject({ status: 403, body: { errors: [{ code }] } });
    }
    expect((await db.select().from(agentApprovals).where(eq(agentApprovals.id, proposal!.id)))[0]).toEqual(proposal);
    expect(await grants()).toHaveLength(0);

    expect((await post(admin, path, { decision: 'approved' })).status).toBe(200);
    expect(await grants()).toMatchObject([{ agentRole: 'writer', capability: 'items:write', level: 3 }]);
  });

  it.each([
    { label: 'an API key', auth: orgKey, decidedBy: null },
    { label: 'a user session', auth: admin, decidedBy: ADMIN },
  ])('an agent reviewer behind $label decides an ordinary approval, recorded as the agent', async ({ auth, decidedBy }) => {
    await db.insert(settings).values({ siteId: SITE, key: 'contentOs', value: { agentReview: true } });
    const { parked, title } = await parkUpdate();
    const reviewer = await new AgentRunService(db, SITE).ensureRun({ title: 'reviewer' });
    const reply = await post(auth, `/agent/approvals/${parked.agentId}/agent-decide`, {
      reviewerRunId: reviewer.runId, decision: 'approved', confidence: 1,
    });
    expect(reply.status, JSON.stringify(reply.body)).toBe(200);
    expect(await title()).toBe('b');
    expect((await db.select().from(agentApprovals).where(eq(agentApprovals.id, parked.agentId)))[0]).toMatchObject({
      status: 'approved', decidedBy, approverType: 'agent', approverRunId: reviewer.runId,
    });
    expect((await db.select().from(aiApprovals).where(eq(aiApprovals.id, parked.legacyId)))[0]!.decidedBy).toBe(decidedBy);
  });

  it('the agent reviewer route answers 403 HUMAN_ONLY', async () => {
    await db.insert(settings).values({ siteId: SITE, key: 'contentOs', value: { agentReview: true } });
    const parked = await parkKey();
    const reviewer = await new AgentRunService(db, SITE).ensureRun({ title: 'reviewer' });
    const reply = await post(admin, `/agent/approvals/${parked.agentId}/agent-decide`, {
      reviewerRunId: reviewer.runId, decision: 'approved', confidence: 1,
    });
    expect(reply).toMatchObject({ status: 403, body: { errors: [{ code: 'HUMAN_ONLY' }] } });
    expect(await minted()).toHaveLength(0);
  });
});
