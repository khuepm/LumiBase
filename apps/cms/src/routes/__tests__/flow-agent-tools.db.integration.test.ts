import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { and, eq, inArray } from 'drizzle-orm';
import { agentApprovals, agentRuns, flowRevisions, flowRuns, flows, organizations, settings, sites, userSites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { insertFlow } from '../../__tests__/helpers/flows-db';
import type { AppEnv } from '../../env';
import { withAuth } from '../../middleware/auth';
import { withControlPlaneAccessGuard } from '../../middleware/control-plane-access-guard';
import { withSiteMembership } from '../../middleware/site-membership';
import { withStudioAccess } from '../../middleware/studio-access';
import { withTenant } from '../../middleware/tenant';
import { AgentRunService } from '../../services/agent-run-service';
import { processAgentRunJob } from '../../services/agent-run-worker';
import { AutonomyService } from '../../services/autonomy-service';
import { AISecureHarness } from '../../services/ai-harness';
import { CONTENT_OS_SETTINGS_KEY } from '../../services/feature-flags';
import { flowSkills, queuedFlowAccess } from '../../services/flow-agent-tools';
import { updateFlowRecord } from '../../services/flow-management';
import { provisionSite } from '../../services/site-provisioning';
import { agentRouter } from '../agent';
import { mcpRouter } from '../mcp';

/**
 * Flow agent tools (E06, Req 5) over MCP: the real middleware chain, harness,
 * approval route and Postgres. What a call reports is checked against the rows.
 */

const ORG = 'org_flow_tools';
const SITE = 'site_flow_tools';
const OTHER = 'site_flow_tools_b';
const ADMIN = 'usr_flow_tools_admin';
const ADMIN2 = 'usr_flow_tools_admin2';
const MEMBER = 'usr_flow_tools_member';
const secret = 'flow-agent-tools-test-signing-key';
const ENV = { JWT_SECRET: secret } as unknown as AppEnv['Bindings'];
const TOKEN = 'whk_secret_value';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

describe.skipIf(!hasDbIntegrationUrl)('flow agent tools — real chain, DB integration', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let memberRole: string;
  let otherAdminRole: string;
  let flow: typeof flows.$inferSelect;

  const request = async (path: string, user: string, body: unknown) => {
    const jwt = await new SignJWT({ userId: user, siteId: SITE, tokenVersion: 0 })
      .setProtectedHeader({ alg: 'HS256' }).setAudience('studio').setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(secret));
    const res = await app.request(
      path,
      { method: 'POST', headers: { authorization: `Bearer ${jwt}`, 'content-type': 'application/json', 'X-Lumi-Site': SITE }, body: JSON.stringify(body) },
      ENV,
    );
    return { status: res.status, json: (await res.json()) as Json };
  };
  const call = async (user: string, name: string, args: Record<string, unknown>): Promise<Json> => {
    const { json } = await request('/api/v1/mcp', user, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return json.result?.structuredContent ?? json;
  };
  const decide = (user: string, id: string) => request(`/api/v1/agent/approvals/${id}/decide`, user, { decision: 'approved' });
  const stored = async (id = flow.id) => (await db.select().from(flows).where(eq(flows.id, id)))[0]!;
  const revisions = () => db.select().from(flowRevisions).where(eq(flowRevisions.siteId, SITE));
  const base = () => ({ id: flow.id, baseUpdatedAt: flow.updatedAt.toISOString() });
  /** Asks, checks that nothing ran, and has another admin approve. */
  const approved = async (name: string, args: Record<string, unknown>) => {
    const before = await stored();
    const parked = await call(ADMIN, name, args);
    expect(parked.status, JSON.stringify(parked)).toBe('pending_approval');
    expect(await stored()).toEqual(before);
    return decide(ADMIN2, parked.agentApprovalId);
  };
  /** The decision was made but the change was refused: nothing may differ. */
  const refusedAfterApproval = async (name: string, args: Record<string, unknown>, code: string) => {
    const before = [await stored(), await revisions()];
    const res = await approved(name, args);
    expect(JSON.stringify(res.json)).toContain(code);
    expect([await stored(), await revisions()]).toEqual(before);
  };

  const clean = async () => {
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.id, [ADMIN, ADMIN2, MEMBER]));
  };

  beforeAll(async () => {
    db = await connectDbIntegration('flow-agent-tools');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache: new MemoryCacheProvider() } as never);
      c.set('requestId', 'req_flow_tools');
      await next();
    });
    app.use('*', withTenant(), withAuth(), withSiteMembership(), withStudioAccess(), withControlPlaneAccessGuard());
    app.route('/api/v1/mcp', mcpRouter);
    app.route('/api/v1/agent', agentRouter);
  });
  afterAll(async () => {
    if (db) await clean().catch(() => undefined);
  });
  beforeEach(async () => {
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: ORG });
    await db.insert(users).values([ADMIN, ADMIN2, MEMBER].map((id) => ({ id, email: `${id}@example.test`, status: 'active' })));
    const site = await provisionSite(db, { id: SITE, name: SITE, organizationId: ORG });
    otherAdminRole = (await provisionSite(db, { id: OTHER, name: OTHER, organizationId: ORG })).administratorRoleId;
    memberRole = site.memberRoleId;
    await db.insert(userSites).values([
      { userId: ADMIN, siteId: SITE, roleId: site.administratorRoleId },
      { userId: ADMIN2, siteId: SITE, roleId: site.administratorRoleId },
      { userId: MEMBER, siteId: SITE, roleId: memberRole },
    ]);
    await db
      .insert(settings)
      .values({ siteId: SITE, key: CONTENT_OS_SETTINGS_KEY, scope: 'site', value: { mcp: true } })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: { mcp: true } } });
    flow = await insertFlow(db, SITE, {
      name: 'Before', triggerType: 'webhook', triggerOptions: { token: TOKEN, note: 'a' },
      graph: {
        entry: 'c',
        nodes: [
          { id: 'c', key: 'condition', options: { path: 'input.ok' }, next: 'x', onError: 'y' },
          { id: 'x', key: 'log', options: {} },
          { id: 'y', key: 'log', options: {} },
        ],
      },
    });
  });

  it('checkFlows and listFlowRevisions answer at once, as REST does', async () => {
    const checked = await call(ADMIN, 'checkFlows', {});
    expect(checked.status, JSON.stringify(checked)).toBe('executed');
    expect(checked.data.upgrade.flows).toEqual([expect.objectContaining({ id: flow.id })]);
    expect(checked.data.checks.map((c: Json) => c.id)).toContain('mail.flag');
    expect(await call(ADMIN, 'listFlowRevisions', { id: flow.id })).toMatchObject({ status: 'executed', data: { revisions: [] } });
  });

  it('updateFlow waits for a person, then writes what PATCH would, and hides the token', async () => {
    const res = await approved('updateFlow', { ...base(), change: { patch: { name: 'After', triggerOptions: { note: 'b' } } } });
    expect(res.status, JSON.stringify(res.json)).toBe(200);
    expect(JSON.stringify(res.json)).not.toContain(TOKEN);
    expect(await stored()).toMatchObject({ name: 'After', triggerOptions: { token: TOKEN, note: 'b' } });
    expect(await revisions()).toEqual([
      expect.objectContaining({ flowId: flow.id, reason: 'update', authorType: 'agent', userId: ADMIN, snapshot: expect.objectContaining({ name: 'Before' }) }),
    ]);

    const twin = await insertFlow(db, SITE, { name: 'Before', triggerType: 'webhook', triggerOptions: { token: TOKEN, note: 'a' }, graph: flow.graph });
    await updateFlowRecord(db, SITE, twin.id, { patch: { name: 'After', triggerOptions: { token: TOKEN, note: 'b' } }, author: { type: 'human' } });
    const same = ({ name, status, triggerOptions, graph }: typeof flow) => ({ name, status, triggerOptions, graph });
    expect(same(await stored(twin.id))).toEqual(same(await stored()));
    const [a, b] = await revisions();
    expect(a!.snapshot).toEqual(b!.snapshot);
  });

  it('conditionUpgrade applies the stated choice; revertFlow puts the flow back', async () => {
    await approved('updateFlow', { ...base(), change: { conditionUpgrade: [{ nodeId: 'c', action: 'no-branch' }] } });
    const upgraded = await stored();
    expect((upgraded.graph as Json).nodes[0].branches).toEqual({ true: 'x', false: 'y' });
    const listed = await call(ADMIN, 'listFlowRevisions', { id: flow.id });
    const [revision] = listed.data.revisions;
    expect(revision).toMatchObject({ reason: 'upgrade' });
    const res = await approved('revertFlow', { id: flow.id, baseUpdatedAt: upgraded.updatedAt.toISOString(), revisionId: revision.id });
    expect(JSON.stringify(res.json)).not.toContain(TOKEN);
    expect(await stored()).toMatchObject({ graph: flow.graph, triggerOptions: { token: TOKEN, note: 'a' } });
  });

  it('keeps the stored token when the masked one comes back, and accepts no other', async () => {
    await approved('updateFlow', { ...base(), change: { patch: { triggerOptions: { token: '***', note: 'b' } } } });
    expect((await stored()).triggerOptions).toEqual({ token: TOKEN, note: 'b' });
    flow = await stored();
    await refusedAfterApproval('updateFlow', { ...base(), change: { patch: { triggerOptions: { token: 'chosen-by-agent' } } } }, 'FLOW_TOKEN_NOT_ALLOWED');
  });

  it('an approval given after the flow changed writes nothing', async () => {
    const parked = await call(ADMIN, 'updateFlow', { ...base(), change: { patch: { name: 'Stale' } } });
    await updateFlowRecord(db, SITE, flow.id, { patch: { name: 'Edited meanwhile' }, author: { type: 'human' } });
    const res = await decide(ADMIN2, parked.agentApprovalId);
    expect(JSON.stringify(res.json)).toContain('FLOW_VERSION_CONFLICT');
    expect((await stored()).name).toBe('Edited meanwhile');
    expect(await revisions()).toHaveLength(1);
  });

  it('a requester who is no longer an admin gets nothing, although the approval was given', async () => {
    const parked = await call(ADMIN, 'updateFlow', { ...base(), change: { patch: { name: 'Demoted' } } });
    await db.update(userSites).set({ roleId: memberRole }).where(and(eq(userSites.userId, ADMIN), eq(userSites.siteId, SITE)));
    const res = await decide(ADMIN2, parked.agentApprovalId);
    expect(res.status).not.toBe(200);
    expect((await stored()).name).toBe('Before');
  });

  it('members are refused', async () => {
    for (const [name, args] of [
      ['checkFlows', {}],
      ['listFlowRevisions', { id: flow.id }],
      ['updateFlow', { ...base(), change: { patch: { name: 'x' } } }],
      ['revertFlow', { ...base(), revisionId: 'r' }],
    ] as const) {
      expect(JSON.stringify(await call(MEMBER, name, args)), name).toMatch(/denied|FORBIDDEN|error/i);
    }
    expect((await stored()).name).toBe('Before');
  });

  it('a flow of another site does not exist here', async () => {
    const foreign = await insertFlow(db, OTHER, { name: 'Foreign' });
    const args = { id: foreign.id, baseUpdatedAt: foreign.updatedAt.toISOString() };
    await refusedAfterApproval('updateFlow', { ...args, change: { patch: { name: 'Taken' } } }, 'FLOW_NOT_FOUND');
    await refusedAfterApproval('updateFlow', { ...args, change: { patch: { triggerOptions: {} } } }, 'FLOW_NOT_FOUND');
    await refusedAfterApproval('revertFlow', { ...args, revisionId: 'r' }, 'FLOW_NOT_FOUND');
    expect(await call(ADMIN, 'listFlowRevisions', { id: foreign.id })).toMatchObject({ code: 'FLOW_NOT_FOUND' });
    expect((await stored(foreign.id)).name).toBe('Foreign');
  });

  it('refuses arguments it would have to guess about', async () => {
    const patch = { name: 'x' };
    const bad: Array<Record<string, unknown>> = [
      { id: flow.id, change: { patch } },
      base(),
      { ...base(), patch },
      { ...base(), change: {} },
      { ...base(), change: { patch, conditionUpgrade: [{ nodeId: 'c', action: 'no-branch' }] } },
      { ...base(), change: { patch: { siteId: OTHER } } },
      { ...base(), change: { patch: { id: 'other' } } },
    ];
    for (const args of bad) {
      const res = await call(ADMIN, 'updateFlow', args);
      expect(res.status, JSON.stringify(args)).not.toBe('pending_approval');
      expect(res.status, JSON.stringify(args)).not.toBe('executed');
    }
  });

  describe('without the route in front', () => {
    const access = (admin: boolean) => ({ callerIsAdmin: async () => admin, isAdmin: async () => admin }) as never;
    const harness = (admin: boolean) =>
      new AISecureHarness({ db, siteId: SITE, enableAgentHarnessAudit: true, cache: new MemoryCacheProvider(), backendTemplates: access(admin) });

    it.each(['updateFlow', 'revertFlow'])('an L4 grant does not let %s run on its own', async (name) => {
      await new AutonomyService({ db, siteId: SITE }).setGrant('lumibase-copilot', 'flows:write', 4);
      const args = name === 'updateFlow' ? { ...base(), change: { patch: { name: 'Auto' } } } : { ...base(), revisionId: 'r' };
      expect(await harness(true).execute(name, args, ['flows:write'], 'test')).toMatchObject({ status: 'pending_approval' });
      expect((await stored()).name).toBe('Before');
    });

    it.each(['updateFlow', 'revertFlow'])('only a person releases %s: an API key or an agent cannot', async (name) => {
      const args = name === 'updateFlow' ? { ...base(), change: { patch: { name: 'Auto' } } } : { ...base(), revisionId: 'r' };
      const parked = await call(ADMIN, name, args);
      expect(parked.status, JSON.stringify(parked)).toBe('pending_approval');
      const [row] = await db.select().from(agentApprovals).where(eq(agentApprovals.id, parked.agentApprovalId));
      for (const decider of [undefined, { kind: 'agent' }, { kind: 'api_key' }] as const) {
        const refused = await harness(true).executeApproved(row!.legacyApprovalId!, ADMIN, ['admin'], decider as never);
        expect(refused, decider?.kind).toMatchObject({ status: 'denied', code: 'HUMAN_APPROVAL_REQUIRED' });
      }
      expect((await stored()).name).toBe('Before');
    });

    it('capabilities and the admin check are both needed', async () => {
      expect(await harness(true).execute('checkFlows', {}, ['items:read'], 'test')).toMatchObject({ status: 'denied' });
      expect(await harness(true).execute('updateFlow', { ...base(), change: { patch: { name: 'x' } } }, ['flows:read'], 'test')).toMatchObject({ status: 'denied' });
      expect(await harness(false).execute('checkFlows', {}, ['flows:read'], 'test')).toMatchObject({ code: 'FORBIDDEN' });
      expect(await harness(true).execute('checkFlows', {}, ['flows:read'], 'test')).toMatchObject({ status: 'executed' });
    });

    it('writes only for an approval, and its result hides the token', async () => {
      const skills = (requester: unknown) => flowSkills({ db, siteId: SITE, access: access(true) }, () => requester as never);
      const args = { ...base(), change: { patch: { name: 'x' } } };
      await expect(skills(null).updateFlow!.handler(args)).rejects.toMatchObject({ code: 'APPROVAL_REQUIRED' });
      expect((await stored()).name).toBe('Before');
      const result = await skills({ userId: null, siteId: SITE }).updateFlow!.handler(args);
      expect(result).toMatchObject({ updated: true, flow: { name: 'x', triggerOptions: { token: '***', note: 'a' } } });
      expect(JSON.stringify(result)).not.toContain(TOKEN);
    });

    // ── The older flow skills follow the same rules (B340, B342) ─────────────

    const OLD_WRITES = ['createFlow', 'deleteFlow', 'runFlow'] as const;
    const oldArgs = (name: (typeof OLD_WRITES)[number], id = flow.id) =>
      name === 'createFlow' ? { name: 'New', triggerType: 'webhook', triggerOptions: { token: TOKEN }, graph: { entry: 'x', nodes: [{ id: 'x', key: 'log', options: {} }] } } : { id };
    const state = async () => [
      await db.select().from(flows).where(inArray(flows.siteId, [SITE, OTHER])).orderBy(flows.id),
      await db.select().from(flowRuns).where(inArray(flowRuns.siteId, [SITE, OTHER])),
    ];

    it.each(OLD_WRITES)('%s needs a site admin: the requester while an approval runs, else the caller', async (name) => {
      const before = await state();
      const skill = (requester: unknown, requesterIsAdmin: boolean, callerIsAdmin: boolean) =>
        flowSkills(
          { db, siteId: SITE, access: { isAdmin: async () => requesterIsAdmin, callerIsAdmin: async () => callerIsAdmin } },
          () => requester as never,
        )[name]!.handler(oldArgs(name));
      // An admin who approves does not stand in for a requester who is not one.
      await expect(skill({ userId: MEMBER, siteId: SITE }, false, true)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(skill(null, true, false)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(flowSkills({ db, siteId: SITE }, () => null)[name]!.handler(oldArgs(name))).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
      expect(await state()).toEqual(before);
      await skill({ userId: ADMIN, siteId: SITE }, true, false);
      expect(await state()).not.toEqual(before);
    });

    it('deleteFlow waits for approval whatever the autonomy level', async () => {
      await new AutonomyService({ db, siteId: SITE }).setGrant('lumibase-copilot', 'flows:write', 4);
      const before = await state();
      // For a non-admin too: the test above shows that the approved call is then refused.
      for (const isAdmin of [true, false]) {
        expect(await harness(isAdmin).execute('deleteFlow', oldArgs('deleteFlow'), ['flows:write'], 'test')).toMatchObject({ status: 'pending_approval' });
      }
      expect(await state()).toEqual(before);
    });

    it('an L4 grant does not replace the admin check of runFlow', async () => {
      const [name, capability] = ['runFlow', 'flows:run'] as const;
      await new AutonomyService({ db, siteId: SITE }).setGrant('lumibase-copilot', capability, 4);
      const before = await state();
      expect(await harness(false).execute(name, oldArgs(name), [capability], 'test')).toMatchObject({ status: 'denied', code: 'FORBIDDEN' });
      expect(await state()).toEqual(before);
      expect(await harness(true).execute(name, oldArgs(name), [capability], 'test')).toMatchObject({ status: 'executed' });
    });

    it('create, delete and run stay inside the site', async () => {
      const foreign = await insertFlow(db, OTHER, { name: 'Foreign' });
      const skills = flowSkills({ db, siteId: SITE, access: access(true) }, () => null);
      await skills.deleteFlow!.handler({ id: foreign.id });
      expect((await stored(foreign.id)).name).toBe('Foreign');
      await expect(skills.runFlow!.handler({ id: foreign.id })).rejects.toMatchObject({ code: 'FLOW_NOT_FOUND' });
      expect(await db.select().from(flowRuns).where(eq(flowRuns.flowId, foreign.id))).toEqual([]);
      const created = (await skills.createFlow!.handler({ ...oldArgs('createFlow'), siteId: OTHER })) as Json;
      expect(await stored(created.flow.id)).toMatchObject({ siteId: SITE, triggerOptions: { token: TOKEN } });
    });

    it('runFlow records the run as REST does', async () => {
      const skills = flowSkills({ db, siteId: SITE, access: access(true) }, () => null);
      const result = (await skills.runFlow!.handler({ id: flow.id, input: { ok: true } })) as Json;
      expect(result).toMatchObject({ status: 'success' });
      const [run] = await db.select().from(flowRuns).where(eq(flowRuns.id, result.runId));
      expect(run).toMatchObject({ siteId: SITE, flowId: flow.id, status: 'success', input: { ok: true } });
      expect(run!.startedAt && run!.finishedAt).toBeInstanceOf(Date);
    });

    it('listFlows needs a site admin, as GET /flows does', async () => {
      const list = (isAdmin: boolean) => flowSkills({ db, siteId: SITE, access: access(isAdmin) }, () => null).listFlows!.handler({});
      await expect(list(false)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(flowSkills({ db, siteId: SITE }, () => null).listFlows!.handler({})).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
      expect(((await list(true)) as Json).flows).toHaveLength(1);
    });

    it('listFlows and createFlow show the flow without its token, and only flows of this site', async () => {
      await insertFlow(db, OTHER, { name: 'Foreign', triggerOptions: { token: 'whk_other' } });
      const skills = flowSkills({ db, siteId: SITE, access: access(true) }, () => null);
      const listed = (await skills.listFlows!.handler({})) as Json;
      expect(listed.flows).toEqual([expect.objectContaining({ id: flow.id, triggerOptions: { token: '***', note: 'a' } })]);
      const created = (await skills.createFlow!.handler(oldArgs('createFlow'))) as Json;
      expect(created.flow.triggerOptions).toEqual({ token: '***' });
      expect(JSON.stringify([listed, created])).not.toContain(TOKEN);
    });

    it('a queued job is checked as the principal it was enqueued for', async () => {
      await db.insert(userSites).values({ userId: MEMBER, siteId: OTHER, roleId: otherAdminRole });
      const ctx = (userId: string) => ({ userId, siteId: SITE, roleId: null, ip: null, headers: {}, apiKey: null }) as never;
      expect(await queuedFlowAccess(db, ctx(ADMIN)).callerIsAdmin()).toBe(true);
      expect(await queuedFlowAccess(db, ctx(MEMBER)).callerIsAdmin()).toBe(false); // an admin, but of another site
      expect(await queuedFlowAccess(db, null).callerIsAdmin()).toBe(false);

      const job = async (principal: unknown) => {
        const run = await new AgentRunService(db, SITE).ensureRun({ title: 'queued', status: 'queued' });
        await processAgentRunJob({ db, env: { LLM_PROVIDER: 'echo', LUMIBASE_ENV: 'development' } } as never, {
          siteId: SITE, goalId: run.goalId, runId: run.runId, skillName: 'runFlow', arguments: { id: flow.id },
          userId: null, contextMessage: 'queued', principal: principal as never, ...(principal ? {} : { capabilities: ['flows:run'] }),
        });
        return (await db.select().from(agentRuns).where(eq(agentRuns.id, run.runId)))[0]!;
      };
      await new AutonomyService({ db, siteId: SITE }).setGrant('lumibase-copilot', 'flows:run', 4);
      expect((await job(null)).status).toBe('failed');
      expect(await db.select().from(flowRuns).where(eq(flowRuns.siteId, SITE))).toEqual([]);
      const done = await job({ type: 'user', siteId: SITE, userId: ADMIN });
      expect(done.status, done.error ?? '').toBe('succeeded');
      expect(await db.select().from(flowRuns).where(eq(flowRuns.siteId, SITE))).toHaveLength(1);
    });
  });
});
