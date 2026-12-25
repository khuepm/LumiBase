import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import {
  agentApprovals,
  agentAutonomyGrants,
  agentRuns,
  agentToolCalls,
  agentTools,
  aiApprovals,
  collections,
  items,
  roles,
  settings,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { validArgsFor } from '../../test-utils/agent-tool-args';
import { AISecureHarness, CORE_SKILLS, type SkillDefinition } from '../ai-harness';
import { IRREVERSIBLE_SKILLS, NEVER_AUTONOMOUS_SKILLS, isHumanOnlySkill } from '../approval-human-only';
import type { ApprovalDecider } from '../external-action-audit';
import { createHttpEchoTool } from '../external-action-reference-tool';
import { ExternalActionToolRegistry, type ExternalActionToolDefinition } from '../external-action-tools';

/**
 * The `humanOnly` contract, against REAL PostgreSQL.
 *
 * The probe skill is built so that no older rule can save it: it is not
 * `dangerous`, its capability is not a write, and its name does not start with
 * `delete`. Whatever holds it is `humanOnly` and nothing else, and every group
 * runs the same probe without the flag as its control.
 */

const SITE = 'site_human_only_gate';
const ADMIN = 'usr_human_only_gate';
const ADMIN_ROLE = 'role_human_only_gate';
const AGENT = 'human-only-agent';
const PROBE = 'probeHumanOnly';
const HUMAN: ApprovalDecider = { kind: 'human', userId: ADMIN };

describe.skipIf(!hasDbIntegrationUrl)('human-only gate — DB integration', () => {
  let db: Database;
  const handler = vi.fn(async () => ({ ran: true }));

  function registerProbe(over: Partial<SkillDefinition> = {}): void {
    CORE_SKILLS[PROBE] = {
      name: PROBE,
      description: 'Human-only probe',
      requiredCapabilities: ['config:read'],
      service: 'agent',
      handler,
      humanOnly: true,
      ...over,
    };
  }

  const harness = (over: Partial<ConstructorParameters<typeof AISecureHarness>[0]> = {}) =>
    new AISecureHarness({ db, siteId: SITE, enableAgentHarnessAudit: true, ...over });

  const requestedByPrincipal = { kind: 'principal' as const, ref: { type: 'user' as const, siteId: SITE, userId: ADMIN } };

  const call = (target: AISecureHarness, skill = PROBE, args: Record<string, unknown> = {}, envelope: Record<string, unknown> = {}) =>
    target.execute(skill, args, ['admin'], 'fixture', { agentName: AGENT, requestedByPrincipal, ...envelope });

  const grant = (level: number, ...capabilities: string[]) =>
    db.insert(agentAutonomyGrants).values(capabilities.map((capability) => ({ siteId: SITE, agentRole: AGENT, capability, level })));

  const approvals = () => db.select().from(agentApprovals).where(eq(agentApprovals.siteId, SITE));

  beforeAll(async () => {
    db = await connectDbIntegration('human-only-gate');
  });

  const cleanup = async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(eq(users.id, ADMIN));
  };
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });
  afterEach(() => {
    delete CORE_SKILLS[PROBE];
  });

  beforeEach(async () => {
    handler.mockClear();
    registerProbe();
    await cleanup();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Human only',
    });
    await db.insert(users).values({ id: ADMIN, email: 'human-only-gate@example.dev' });
    await db.insert(roles).values({ id: ADMIN_ROLE, siteId: SITE, name: 'Admin', adminAccess: true, appAccess: true });
    await db.insert(userSites).values({ userId: ADMIN, siteId: SITE, roleId: ADMIN_ROLE });
  });

  async function expectParked(result: { status: string }): Promise<void> {
    expect(result.status).toBe('pending_approval');
    expect(handler).not.toHaveBeenCalled();
    const rows = await approvals();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: 'approval', status: 'pending', approvalPolicy: 'human_required' });
  }

  // ── Never runs without an approval ───────────────────────────────────────

  it('parks with no grant', async () => {
    await expectParked(await call(harness()));
  });

  it('parks under an L4 grant', async () => {
    await grant(4, 'config:read', PROBE);
    await expectParked(await call(harness()));
  });

  it('parks under an L3 grant with the veto window on', async () => {
    await grant(3, 'config:read', PROBE);
    await db.insert(settings).values({ siteId: SITE, key: 'contentOs', value: { vetoWindow: true } });
    await expectParked(await call(harness()));
  });

  it('is refused at L0, with nothing left to approve', async () => {
    const result = await call(harness(), PROBE, {}, { autonomyCap: 0 });
    expect(result).toMatchObject({ status: 'denied', code: 'AUTONOMY_SHADOW' });
    expect(handler).not.toHaveBeenCalled();
    expect(await approvals()).toHaveLength(0);
  });

  it('parks when a site override calls it safe', async () => {
    await db.insert(agentTools).values({
      siteId: SITE,
      name: PROBE,
      description: 'override',
      requiredCapabilities: [],
      riskPolicy: { level: 'safe', approvalPolicy: 'none' },
      owner: 'site',
    });
    await grant(4, 'config:read', PROBE);
    await expectParked(await call(harness()));
  });

  it('never runs directly on the ungoverned path', async () => {
    const result = await call(harness({ enableAgentHarnessAudit: false }));
    expect(result.status).toBe('pending_approval');
    expect(handler).not.toHaveBeenCalled();
    expect(await db.select().from(aiApprovals).where(eq(aiApprovals.siteId, SITE))).toHaveLength(1);
  });

  it('control: the same skill without the flag executes in each of those setups', async () => {
    registerProbe({ humanOnly: false });
    expect((await call(harness())).status).toBe('executed');
    await grant(4, 'config:read', PROBE);
    expect((await call(harness())).status).toBe('executed');
    expect((await call(harness({ enableAgentHarnessAudit: false }))).status).toBe('executed');
    expect(handler).toHaveBeenCalledTimes(3);
  });

  // ── External-action tools ────────────────────────────────────────────────

  function external(over: Partial<ExternalActionToolDefinition>): { target: AISecureHarness; calls: string[] } {
    const calls: string[] = [];
    const registry = new ExternalActionToolRegistry();
    registry.register({
      ...createHttpEchoTool({
        endpoint: 'https://echo.invalid/v1/echo',
        fetch: async (url) => ({ ok: true, status: 200, text: async () => (calls.push(url), '{}') }),
        ...(over.reversibility ? { reversibility: over.reversibility } : {}),
        ...(over.risk ? { risk: over.risk } : {}),
      }),
      secrets: [],
      handler: async () => (calls.push('ran'), { ok: true }),
      humanOnly: over.humanOnly,
    } as ExternalActionToolDefinition);
    return { target: harness({ externalTools: registry }), calls };
  }

  it.each([
    { label: 'low risk, reversible', shape: { risk: 'low', reversibility: 'reversible' } },
    { label: 'read only', shape: { risk: 'low', reversibility: 'read_only' } },
  ] as const)('a human-only external tool never runs by itself: $label', async ({ shape }) => {
    await grant(4, 'echo:send');
    const free = external(shape);
    expect((await call(free.target, 'httpEcho', { message: 'x' })).status, 'control').toBe('executed');
    expect(free.calls).toEqual(['ran']);

    const held = external({ ...shape, humanOnly: true });
    expect((await call(held.target, 'httpEcho', { message: 'x' })).status).toBe('pending_approval');
    expect(await call(held.target, 'httpEcho', { message: 'x' }, { autonomyCap: 0 })).toMatchObject({
      status: 'denied',
      code: 'AUTONOMY_SHADOW',
    });
    expect(held.calls).toEqual([]);
  });

  it('an external issuer session releases an ordinary external tool but not a human-only one', async () => {
    const viaIssuer: ApprovalDecider = { kind: 'human', userId: ADMIN, viaExternalIssuer: true };
    const shape = { risk: 'high', reversibility: 'reversible' } as const;
    const plain = external(shape);
    const parked = await call(plain.target, 'httpEcho', { message: 'x' });
    expect((await plain.target.executeApproved(parked.approvalId!, ADMIN, ['admin'], viaIssuer)).status).toBe('executed');
    expect(plain.calls).toEqual(['ran']);

    const strict = external({ ...shape, humanOnly: true });
    const held = await call(strict.target, 'httpEcho', { message: 'x' });
    expect(await strict.target.executeApproved(held.approvalId!, ADMIN, ['admin'], viaIssuer)).toMatchObject({
      status: 'denied', code: 'HUMAN_APPROVAL_REQUIRED',
    });
    expect(strict.calls).toEqual([]);
  });

  it('refuses to register an external tool whose humanOnly is not a boolean', () => {
    expect(() => external({ humanOnly: 'yes' as unknown as boolean })).toThrow(/humanOnly must be a boolean/);
  });

  // ── The stored policy ────────────────────────────────────────────────────

  it.each([...IRREVERSIBLE_SKILLS, ...NEVER_AUTONOMOUS_SKILLS])('%s parks as human_required under an L4 grant', async (name) => {
    const skill = CORE_SKILLS[name]!;
    expect(isHumanOnlySkill(skill, name)).toBe(true);
    await grant(4, ...skill.requiredCapabilities);
    const result = await call(harness(), name, validArgsFor(name));
    expect(result.status, JSON.stringify(result)).toBe('pending_approval');
    const [row] = await approvals();
    expect(row!.approvalPolicy).toBe('human_required');
  });

  it('control: publishing an item parks as before_execute', async () => {
    const [posts] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning();
    const [item] = await db
      .insert(items)
      .values({ siteId: SITE, collectionId: posts!.id, status: 'published', data: { title: 'a' } })
      .returning();
    const result = await call(harness(), 'updateItem', { collection: 'posts', id: item!.id, data: { title: 'b' } });
    expect(result.status).toBe('pending_approval');
    expect((await approvals())[0]!.approvalPolicy).toBe('before_execute');
  });

  it.each(['createIntent', 'createCdcSubscription'])('%s is human-only by declaration and never runs, even at L4', async (name) => {
    const run = vi.spyOn(CORE_SKILLS[name]!, 'handler');
    try {
      await grant(4, ...CORE_SKILLS[name]!.requiredCapabilities, name);
      const result = await call(harness(), name, validArgsFor(name));
      expect(result.status, JSON.stringify(result)).toBe('pending_approval');
      expect(run).not.toHaveBeenCalled();
      expect((await approvals())[0]!.approvalPolicy).toBe('human_required');
    } finally {
      run.mockRestore();
    }
  });

  it('exactly these core skills are human-only by declaration alone', () => {
    const declared = Object.entries(CORE_SKILLS)
      .filter(([name, skill]) => name !== PROBE && skill.humanOnly === true)
      .map(([name]) => name);
    expect(declared.sort()).toEqual(['createCdcSubscription', 'createForm', 'createIntent', 'proposeFeatureChange', 'revertFlow', 'rollbackFeatureChange', 'setApprovalTtl', 'updateFlow', 'updateForm']);
  });

  // ── Who releases it ──────────────────────────────────────────────────────

  async function expectOnlyAHumanReleases(target: () => AISecureHarness): Promise<void> {
    const [before] = await approvals();
    for (const decider of [undefined, { kind: 'agent' }, { kind: 'api_key' }] as Array<ApprovalDecider | undefined>) {
      const refused = await target().executeApproved(before!.legacyApprovalId!, ADMIN, ['admin'], decider);
      expect(refused, decider?.kind ?? 'absent').toMatchObject({ status: 'denied', code: 'HUMAN_APPROVAL_REQUIRED' });
    }
    expect(handler).not.toHaveBeenCalled();
    expect((await approvals())[0]).toEqual(before);
    const [run] = await db.select().from(agentRuns).where(eq(agentRuns.siteId, SITE));
    expect(run!.status).toBe('awaiting_approval');
    expect(await db.select().from(agentToolCalls).where(eq(agentToolCalls.siteId, SITE))).toHaveLength(1);

    const released = await target().executeApproved(before!.legacyApprovalId!, ADMIN, ['admin'], HUMAN);
    expect(released.status, released.message).toBe('executed');
    expect(handler).toHaveBeenCalledTimes(1);
  }

  it('only a signed-in user releases it, and a refusal writes nothing', async () => {
    await call(harness());
    await expectOnlyAHumanReleases(harness);
  });

  it('the live declaration holds when the stored policy does not say so', async () => {
    await call(harness());
    await db.update(agentApprovals).set({ approvalPolicy: 'before_execute' }).where(and(eq(agentApprovals.siteId, SITE)));
    await expectOnlyAHumanReleases(harness);
  });

  it('the stored policy holds when the skill is registered again without the flag', async () => {
    await call(harness());
    registerProbe({ humanOnly: false });
    await expectOnlyAHumanReleases(harness);
  });
});
