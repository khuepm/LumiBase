import { and, eq, inArray } from 'drizzle-orm';
import {
  activity,
  agentApprovals,
  agentRuns,
  agentToolCalls,
  aiApprovals,
  organizations,
  roles,
  settings,
  sites,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import { AISecureHarness, CORE_SKILLS, type AISecureHarnessConfig } from '../../services/ai-harness';

/** An ordinary (not human-only) approval: dangerous, so it parks; it runs whatever the test passes. */
export const EXPIRY_PROBE = 'probeExpiry';

/** Two sites with one admin each reached through a real role, plus helpers to park and read approvals. */
export function approvalFixture(getDb: () => Database, prefix: string) {
  const SITE = `site_${prefix}`;
  const OTHER = `site_${prefix}_b`;
  const ADMIN = `usr_${prefix}`;

  const cleanup = async () => {
    await getDb().delete(sites).where(inArray(sites.id, [SITE, OTHER]));
    await getDb().delete(users).where(eq(users.id, ADMIN));
  };

  const setup = async () => {
    const db = getDb();
    await cleanup();
    const [org] = await db.select().from(organizations).where(eq(organizations.slug, 'default'));
    await db.insert(users).values({ id: ADMIN, email: `${prefix}@example.dev` });
    for (const id of [SITE, OTHER]) {
      await db.insert(sites).values({ organizationId: org!.id, id, name: id });
      const [existing] = await db.select().from(roles).where(and(eq(roles.siteId, id), eq(roles.systemKey, 'administrator')));
      const roleId = existing?.id ?? `role_${id}`;
      if (!existing) {
        await db.insert(roles).values({ id: roleId, siteId: id, name: 'Administrator', systemKey: 'administrator', adminAccess: true, appAccess: true });
      }
      await db.insert(userSites).values({ userId: ADMIN, siteId: id, roleId });
    }
  };

  const registerProbe = (handler: () => Promise<unknown>) => {
    CORE_SKILLS[EXPIRY_PROBE] = {
      name: EXPIRY_PROBE,
      description: 'Expiry probe',
      requiredCapabilities: ['config:read'],
      service: 'agent',
      dangerous: true,
      handler,
    };
  };

  const harness = (over: Partial<AISecureHarnessConfig> = {}) =>
    new AISecureHarness({ db: getDb(), siteId: SITE, enableAgentHarnessAudit: true, ...over });

  const park = async (over: Partial<AISecureHarnessConfig> = {}, skill = EXPIRY_PROBE, args: Record<string, unknown> = {}) => {
    const siteId = over.siteId ?? SITE;
    const result = await harness(over).execute(skill, args, ['admin'], 'fixture', {
      agentName: 'expiry-agent',
      requestedByPrincipal: { kind: 'principal', ref: { type: 'user', siteId, userId: ADMIN } },
    });
    if (result.status !== 'pending_approval') throw new Error(JSON.stringify(result));
    return { agentId: result.agentApprovalId!, legacyId: result.approvalId!, runId: result.runId!, toolCallId: result.toolCallId! };
  };

  const setTtl = (value: unknown, siteId = SITE) =>
    getDb()
      .insert(settings)
      .values({ siteId, key: 'agentApprovals', value: value as Record<string, unknown> })
      .onConflictDoUpdate({ target: [settings.siteId, settings.key], set: { value: value as Record<string, unknown> } });

  const approval = async (id: string) => (await getDb().select().from(agentApprovals).where(eq(agentApprovals.id, id)))[0]!;
  const legacy = async (id: string) => (await getDb().select().from(aiApprovals).where(eq(aiApprovals.id, id)))[0]!;
  const run = async (id: string) => (await getDb().select().from(agentRuns).where(eq(agentRuns.id, id)))[0]!;
  const toolCall = async (id: string) => (await getDb().select().from(agentToolCalls).where(eq(agentToolCalls.id, id)))[0]!;
  const setDeadline = (id: string, expiresAt: Date | null) =>
    getDb().update(agentApprovals).set({ expiresAt }).where(eq(agentApprovals.id, id));
  const events = (action: string, siteId = SITE) =>
    getDb().select().from(activity).where(and(eq(activity.siteId, siteId), eq(activity.action, action)));

  return { SITE, OTHER, ADMIN, cleanup, setup, registerProbe, harness, park, setTtl, approval, legacy, run, toolCall, setDeadline, events };
}

export const HOUR = 3_600_000;
export const ago = (ms: number) => new Date(Date.now() - ms);
export const ahead = (ms: number) => new Date(Date.now() + ms);
