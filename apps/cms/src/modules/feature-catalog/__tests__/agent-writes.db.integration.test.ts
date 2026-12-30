import {
  agentApprovals, agentAutonomyGrants, aiApprovals, featureChanges, organizations, settings, sites, userSites, users, type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import type { AppEnv, AuthPrincipal } from '../../../env';
import { AISecureHarness } from '../../../services/ai-harness';
import { ConfigService } from '../../../services/config-service';
import { approvalDeciderFromAuth } from '../../../services/governed-capabilities';
import type { ApprovalDecider } from '../../../services/external-action-audit';
import { provisionSite } from '../../../services/site-provisioning';
import { resetReleaseFlagStateForTests } from '../../release-flags/service';
import { featureLifecycleSkills, type FeatureLifecycleToolContext } from '../agent-tools';
import { managedSettingsKeys } from '../catalog';
import { FEATURE_CATALOG } from '../registry';
import { featureChangeServiceFor } from '../request';
import { featureLifecycleToolsFor } from '../tool-context';

/** Agent proposals from the call to the decision, on the real harness and the real services. */

const ORG = 'org_fc_writes', SITE = 'site_fc_writes', OTHER = 'site_fc_writes_b';
const REQUESTER = 'usr_fcw_requester', DECIDER = 'usr_fcw_decider', MEMBER = 'usr_fcw_member', KEY = 'key_fcw';
const AGENT = 'lumibase-copilot';
const ENV = { LUMIBASE_VERSION: '2.7.0', LUMIBASE_RELEASE_FLAGS: 'feature-lifecycle.agent-writes=on' } as unknown as AppEnv['Bindings'];
const REASON = 'Editors asked for it.';

describe.skipIf(!hasDbIntegrationUrl)('agent proposals for feature changes', () => {
  let db: Database;
  const roles = { admin: '', member: '' };
  const user = (userId: string): AuthPrincipal => ({ type: 'user', userId, email: `${userId}@example.test`, roles: [], raw: {} });
  const apiKey = (): AuthPrincipal => ({ type: 'api_key', apiKeyId: KEY, apiKey: { id: KEY }, roles: [], raw: {} }) as unknown as AuthPrincipal;

  /** Run `fn` with a request context of `auth`, as `/mcp` and the approval routes build it. */
  async function as<T>(auth: AuthPrincipal, fn: (args: { harness: AISecureHarness; service: ReturnType<typeof featureChangeServiceFor>; tools: FeatureLifecycleToolContext }) => Promise<T>, siteId = SITE): Promise<T> {
    let out!: T;
    const app = new Hono<AppEnv>();
    app.get('/', async (c) => {
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('auth', auth);
      const cache = new MemoryCacheProvider();
      c.set('runtime', { cache, runtime: 'docker' } as never);
      const harness = new AISecureHarness({
        db, siteId, cache,
        configService: new ConfigService({ db, siteId, managedKeys: managedSettingsKeys(FEATURE_CATALOG) }),
        featureLifecycle: featureLifecycleToolsFor(c),
      });
      out = await fn({ harness, service: featureChangeServiceFor(c), tools: featureLifecycleToolsFor(c) });
      return c.text('ok');
    });
    const res = await app.request('/', {}, ENV);
    expect(await res.text()).toBe('ok');
    return out;
  }
  const execute = (name: string, args: Record<string, unknown>, opts: { auth?: AuthPrincipal; siteId?: string } = {}) =>
    as(opts.auth ?? user(REQUESTER), ({ harness }) =>
      harness.execute(name, args, ['admin'], undefined, {
        requestedByPrincipal: { kind: 'principal', ref: { type: 'user', userId: opts.auth?.userId ?? REQUESTER, siteId: opts.siteId ?? SITE } },
      }), opts.siteId);

  async function propose(key: string, change: Record<string, unknown>) {
    const { fingerprint } = await as(user(REQUESTER), ({ service }) => service.preflight(key, change));
    return execute('proposeFeatureChange', { key, change, reason: REASON, fingerprint });
  }
  const mcpOff = { flags: { 'content-os.mcp': false } };
  /** A proposal waiting for a decision, as the id the decision route takes. */
  async function parked(result = propose('content-os-mcp', mcpOff)): Promise<string> {
    const answer = await result;
    expect(answer.status, answer.message).toBe('pending_approval');
    return answer.approvalId!;
  }
  const decide = (approvalId: string, auth: AuthPrincipal, decider: ApprovalDecider = approvalDeciderFromAuth(auth)) =>
    as(auth, ({ harness }) => harness.executeApproved(approvalId, auth.userId ?? DECIDER, ['admin'], decider));

  const approvals = () => db.select().from(agentApprovals).where(eq(agentApprovals.siteId, SITE));
  const history = () => db.select().from(featureChanges).where(eq(featureChanges.siteId, SITE));
  const store = (key: string, value: Record<string, unknown>) =>
    db.insert(settings).values({ siteId: SITE, key, value }).onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value } });
  const stored = async () => (await db.select().from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, 'contentOs'))))[0]?.value;
  const agentWrites = (on: boolean) => store('release.flags', { 'feature-lifecycle.agent-writes': on });
  const setRole = (userId: string, roleId: string) =>
    db.update(userSites).set({ roleId }).where(and(eq(userSites.siteId, SITE), eq(userSites.userId, userId)));

  async function clean() {
    for (const id of [SITE, OTHER]) await db.delete(sites).where(eq(sites.id, id));
    for (const id of [REQUESTER, DECIDER, MEMBER]) await db.delete(users).where(eq(users.id, id));
    await db.delete(organizations).where(eq(organizations.id, ORG));
  }
  beforeAll(async () => {
    db = await connectDbIntegration('feature-catalog-writes');
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: ORG });
    await db.insert(users).values([REQUESTER, DECIDER, MEMBER].map((id) => ({ id, email: `${id}@example.test`, status: 'active' })));
    const site = await provisionSite(db, { id: SITE, name: SITE, organizationId: ORG });
    const other = await provisionSite(db, { id: OTHER, name: OTHER, organizationId: ORG });
    [roles.admin, roles.member] = [site.administratorRoleId, site.memberRoleId];
    await db.insert(userSites).values([
      { userId: REQUESTER, siteId: SITE, roleId: roles.admin }, { userId: DECIDER, siteId: SITE, roleId: roles.admin },
      { userId: MEMBER, siteId: SITE, roleId: roles.member }, { userId: REQUESTER, siteId: OTHER, roleId: other.administratorRoleId },
    ]);
  });
  afterAll(async () => {
    if (db) await clean();
  });
  beforeEach(async () => {
    resetReleaseFlagStateForTests();
    for (const table of [agentApprovals, aiApprovals, agentAutonomyGrants, featureChanges, settings]) await db.delete(table).where(eq(table.siteId, SITE));
    await db.delete(featureChanges).where(eq(featureChanges.siteId, OTHER));
    await setRole(REQUESTER, roles.admin);
    await agentWrites(true);
    await store('contentOs', { mcp: true });
  });

  /** Refused with `code`, and nothing waits for anybody. */
  const expectRefused = async (result: Promise<{ status: string; code?: string; message?: string }>, code: string) => {
    const answer = await result;
    expect([answer.status, answer.code], answer.message).toEqual(['denied', code]);
    expect(await approvals()).toEqual([]);
    expect(await db.select().from(aiApprovals).where(eq(aiApprovals.siteId, SITE))).toEqual([]);
    return answer;
  };
  /** The decision is refused with `code`, and the feature is as it was. */
  const expectNotApplied = async (result: Promise<{ status: string; code?: string; message?: string }>, code: string) => {
    const answer = await result;
    expect([answer.status, answer.code], answer.message).toEqual(['denied', code]);
    expect(await history()).toEqual([]);
    return answer;
  };

  it('a clean proposal waits for a person, then is applied and recorded with who asked and who approved', async () => {
    const id = await parked();
    const [approval] = await approvals();
    expect(approval).toMatchObject({ approvalPolicy: 'human_required', status: 'pending' });
    expect(await stored()).toEqual({ mcp: true });

    const done = await decide(id, user(DECIDER));
    expect(done.status, done.message).toBe('executed');
    expect(done.data).toMatchObject({ applied: true, change: { featureKey: 'content-os-mcp' } });
    expect(await stored()).toEqual({ mcp: false });
    expect(await history()).toMatchObject([{
      source: 'agent_approval', actorType: 'user', actorUserId: DECIDER, requestedByUserId: REQUESTER, requestedByAgent: AGENT,
      approvalId: approval!.id, reason: REASON, cmsVersion: '2.7.0',
    }]);
    expect((await approvals())[0]!.status).toBe('approved');
  });

  it('a rollback goes the same way', async () => {
    await decide(await parked(), user(DECIDER));
    const [change] = await history();
    const id = await parked(execute('rollbackFeatureChange', { changeId: change!.id, reason: REASON }));
    expect((await decide(id, user(DECIDER))).status).toBe('executed');
    expect(await stored()).toEqual({ mcp: true });
    await db.delete(agentApprovals).where(eq(agentApprovals.siteId, SITE));
    await db.delete(aiApprovals).where(eq(aiApprovals.siteId, SITE));
    await expectRefused(execute('rollbackFeatureChange', { changeId: change!.id, reason: REASON }), 'ALREADY_ROLLED_BACK');
  });

  describe('before anyone is asked', () => {
    it('refuses while agent changes are switched off', async () => {
      await agentWrites(false);
      await expectRefused(propose('content-os-mcp', mcpOff), 'FEATURE_DISABLED');
    });
    it('refuses a requester who is not a site admin', async () => {
      await expectRefused(execute('proposeFeatureChange', { key: 'content-os-mcp', change: mcpOff, reason: REASON, fingerprint: '0'.repeat(64) }, { auth: user(MEMBER) }), 'FORBIDDEN');
    });
    it.each(['content-os.agent-review', 'content-os.veto-window', 'feature-lifecycle.agent-writes'])('refuses to name %s, on or off', async (flag) => {
      const key = flag === 'feature-lifecycle.agent-writes' ? 'feature-lifecycle' : flag.replace('.', '-');
      for (const value of [true, false, null]) await expectRefused(propose(key, { flags: { [flag]: value } }), 'VALIDATION');
    });
    it('refuses config only a person may change, and a rollback that would touch such a switch', async () => {
      await expectRefused(propose('content-os-agent-review', { config: { minConfidence: 0.1 } }), 'HUMAN_ONLY_SWITCH');
      const { change } = await as(user(DECIDER), ({ service }) => service.apply({
        featureKey: 'content-os-agent-review', flags: { 'content-os.agent-review': true }, source: 'rest_catalog', actor: { type: 'user', human: true },
      }));
      await expectRefused(execute('rollbackFeatureChange', { changeId: change.id, reason: REASON }), 'HUMAN_ONLY_SWITCH');
    });
    it('refuses what the preflight blocks, and names the blocker', async () => {
      const answer = await expectRefused(propose('co-editing', { flags: { 'co-editing': true } }), 'PREFLIGHT_FAILED');
      expect(answer.message).toContain('FLAG_NOT_RELEASED (co-editing)');
    });
    it('refuses an unchanged value, a fingerprint of something else and an empty change', async () => {
      await expectRefused(propose('content-os-mcp', { flags: { 'content-os.mcp': true } }), 'NO_CHANGE');
      await expectRefused(propose('content-os-mcp', {}), 'NO_CHANGE');
      await expectRefused(execute('proposeFeatureChange', { key: 'content-os-mcp', change: mcpOff, reason: REASON, fingerprint: '0'.repeat(64) }), 'STALE_PROPOSAL');
    });
    it('does not know a change of another site', async () => {
      const { change } = await as(user(REQUESTER), ({ service }) => service.apply({
        featureKey: 'content-os-mcp', flags: { 'content-os.mcp': true }, source: 'rest_catalog', actor: { type: 'user', human: true },
      }), OTHER);
      await expectRefused(execute('rollbackFeatureChange', { changeId: change.id, reason: REASON }), 'CHANGE_NOT_FOUND');
    });
    it('asks a person even at autonomy L4, and nobody at L0', async () => {
      const grant = (level: number) => db.insert(agentAutonomyGrants).values(
        ['config:write', 'proposeFeatureChange'].map((capability) => ({ siteId: SITE, agentRole: AGENT, capability, level })));
      await grant(4);
      await parked();
      await db.delete(agentAutonomyGrants).where(eq(agentAutonomyGrants.siteId, SITE));
      await db.delete(agentApprovals).where(eq(agentApprovals.siteId, SITE));
      await db.delete(aiApprovals).where(eq(aiApprovals.siteId, SITE));
      await grant(0);
      const shadow = await propose('content-os-mcp', mcpOff);
      expect(shadow.status).toBe('denied');
      expect(await approvals()).toEqual([]);
    });
    it('refuses the generic settings skills on a managed key, without asking', async () => {
      await expectRefused(execute('upsertSetting', { key: 'contentOs', value: { agentReview: true } }), 'SETTING_MANAGED');
      await expectRefused(execute('deleteSetting', { key: 'contentOs' }), 'SETTING_MANAGED');
      expect((await execute('upsertSetting', { key: 'theme', value: {} })).status).toBe('pending_approval');
    });
    it('does the same on the path without run records', async () => {
      const legacy = (name: string, args: Record<string, unknown>) => as(user(REQUESTER), async ({ harness }) => {
        (harness as unknown as { agentHarnessEnabled: boolean }).agentHarnessEnabled = false;
        return harness.execute(name, args, ['admin']);
      });
      await expectRefused(legacy('upsertSetting', { key: 'contentOs', value: {} }), 'SETTING_MANAGED');
      await agentWrites(false);
      await expectRefused(legacy('proposeFeatureChange', { key: 'content-os-mcp', change: mcpOff, reason: REASON, fingerprint: '0'.repeat(64) }), 'FEATURE_DISABLED');
    });
  });

  describe('when it is decided', () => {
    const human: ApprovalDecider = { kind: 'human', userId: DECIDER };
    it('refuses a reviewing agent and an API key', async () => {
      const id = await parked();
      await expectNotApplied(decide(id, user(DECIDER), { kind: 'agent' }), 'HUMAN_APPROVAL_REQUIRED');
      await expectNotApplied(decide(id, apiKey()), 'HUMAN_APPROVAL_REQUIRED');
    });
    it('refuses them, and a person who is no site admin, even if the harness is told otherwise', async () => {
      const id = await parked();
      for (const auth of [apiKey(), user(MEMBER), { ...user(DECIDER), externalIssuer: 'https://idp.test' }]) {
        await expectNotApplied(decide(id, auth as AuthPrincipal, human), 'HUMAN_APPROVAL_REQUIRED');
      }
      expect((await approvals())[0]!.status).toBe('pending');
    });
    it('refuses when the requester is no longer a site admin', async () => {
      const id = await parked();
      await setRole(REQUESTER, roles.member);
      expect((await decide(id, user(DECIDER))).status).toBe('denied');
      expect(await history()).toEqual([]);
    });
    it('refuses for a requester without admin access, whatever the harness let through', async () => {
      const { fingerprint } = await as(user(DECIDER), ({ service }) => service.preflight('content-os-mcp', mcpOff));
      const requester = { userId: MEMBER, siteId: SITE, roleId: null, ip: null, headers: {} };
      const run = as(user(DECIDER), ({ tools }) =>
        featureLifecycleSkills(tools, { requester: () => requester, approval: () => ({ id: 'a', agentName: AGENT }), touched: () => {} })
          .proposeFeatureChange!.handler({ key: 'content-os-mcp', change: mcpOff, reason: REASON, fingerprint })
          .catch((err) => err.code));
      expect(await run).toBe('FORBIDDEN');
      expect(await history()).toEqual([]);
    });
    it('refuses when agent changes were switched off in the meantime', async () => {
      const id = await parked();
      await agentWrites(false);
      await expectNotApplied(decide(id, user(DECIDER)), 'FEATURE_DISABLED');
    });
    it('refuses when the value moved on, keeps the proposal open and says what to do with it', async () => {
      const id = await parked();
      await store('contentOs', {});
      const answer = await expectNotApplied(decide(id, user(DECIDER)), 'STALE_PROPOSAL');
      expect(answer.message).toMatch(/Reject this proposal/);
      expect((await approvals())[0]!.status).toBe('pending');
    });
    it('never runs without an approval', async () => {
      const { fingerprint } = await as(user(DECIDER), ({ service }) => service.preflight('content-os-mcp', mcpOff));
      const direct = await as(user(DECIDER), ({ harness }) => harness.runSkill('proposeFeatureChange', { key: 'content-os-mcp', change: mcpOff, reason: REASON, fingerprint }));
      expect(direct).toMatchObject({ success: false, code: 'APPROVAL_REQUIRED' });
      expect(await history()).toEqual([]);
    });
  });
});
