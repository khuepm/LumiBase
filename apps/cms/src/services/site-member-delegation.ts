import { organizationMembers, roles, sites, userSites, users, type Database } from '@lumibase/database';
import { and, eq, inArray, ne } from 'drizzle-orm';
import type { Context } from 'hono';
import type { AppEnv } from '../env';
import { systemDbFor } from '../middleware/db';
import { organizationRoleForSite } from './organization-access';

/**
 * Top-down delegation for site membership (#1067).
 *
 * Admin scope already follows the data model: an organization `owner`/`admin`
 * administers every site of the organization (inherited, see
 * `site-admin-access.ts`), while the site's `administrator` role administers
 * that one site. `requireSiteAdmin` only answers "is this principal an admin of
 * the active site?", so a site-scoped admin could still act above their scope
 * through `/users`. The rules here close that:
 *
 * - A role assigned to a member must be one of the active site's roles.
 * - A site-scoped admin cannot change, remove or impersonate someone who
 *   outranks the site: the bootstrap admin or an owner/admin of the site's
 *   organization. Those are managed at the organization tier
 *   (`/api/v1/orgs/:orgId/members`), where `LAST_OWNER` applies.
 * - Account status is account-wide (it locks every site), so a site-scoped
 *   admin may change it only for someone who belongs to no other site.
 */

export type DelegationTier = 'organization' | 'site';

export type DelegationRefusal = 'ROLE_NOT_IN_SITE' | 'OUTRANKS_SCOPE' | 'STATUS_OUTSIDE_SCOPE';

export const DELEGATION_MESSAGES: Record<DelegationRefusal, string> = {
  ROLE_NOT_IN_SITE: 'The role does not belong to this site.',
  OUTRANKS_SCOPE:
    'This user is the instance owner or an owner/admin of the organization. Manage them from the organization members.',
  STATUS_OUTSIDE_SCOPE:
    'This user also belongs to other sites. Only an organization owner or admin can change their account status.',
};

export const DELEGATION_STATUS: Record<DelegationRefusal, 400 | 403> = {
  ROLE_NOT_IN_SITE: 400,
  OUTRANKS_SCOPE: 403,
  STATUS_OUTSIDE_SCOPE: 403,
};

/** The tier the request's principal administers the active site at. */
export async function delegationTier(c: Context<AppEnv>): Promise<DelegationTier> {
  const auth = c.get('auth');
  const siteId = c.get('siteId');
  if (!auth || !siteId) return 'site';
  // Explicit admin dev tokens and Cloudflare Access admins carry no user row;
  // they are instance-level operators, the same carve-out `isSiteAdmin` makes.
  if (auth.raw?.dev === true && auth.roles?.includes('admin')) return 'organization';
  const db = systemDbFor(c);
  if (auth.apiKeyId) {
    if (auth.apiKey?.scope !== 'organization' || typeof auth.apiKey.organizationId !== 'string') return 'site';
    const [site] = await db.select({ organizationId: sites.organizationId }).from(sites)
      .where(eq(sites.id, siteId)).limit(1);
    return site?.organizationId === auth.apiKey.organizationId ? 'organization' : 'site';
  }
  if (!auth.userId) return auth.roles?.includes('admin') ? 'organization' : 'site';
  return (await outranksSite(db, auth.userId, siteId)) ? 'organization' : 'site';
}

/** Bootstrap admin, or owner/admin of the organization that owns `siteId`. */
export async function outranksSite(db: Database, userId: string, siteId: string): Promise<boolean> {
  const [user] = await db.select({ isBootstrap: users.isBootstrap }).from(users)
    .where(eq(users.id, userId)).limit(1);
  if (user?.isBootstrap) return true;
  return (await organizationRoleForSite(db, userId, siteId)) !== null;
}

/** Whether `roleId` is one of the site's roles. */
export async function roleBelongsToSite(db: Database, siteId: string, roleId: string): Promise<boolean> {
  const [row] = await db.select({ id: roles.id }).from(roles)
    .where(and(eq(roles.id, roleId), eq(roles.siteId, siteId))).limit(1);
  return Boolean(row);
}

/** Whether `userId` is a member of any site other than `siteId`. */
export async function belongsToOtherSite(db: Database, userId: string, siteId: string): Promise<boolean> {
  const [row] = await db.select({ siteId: userSites.siteId }).from(userSites)
    .where(and(eq(userSites.userId, userId), ne(userSites.siteId, siteId))).limit(1);
  return Boolean(row);
}

/**
 * Per member: their organization role on the site's organization (owner/admin
 * only) and whether they outrank a site-scoped admin. One query per table,
 * not per row.
 */
export async function memberRanks(
  db: Database,
  siteId: string,
  userIds: ReadonlyArray<string>,
): Promise<Map<string, { organizationRole: 'owner' | 'admin' | null; outranksSite: boolean }>> {
  const out = new Map<string, { organizationRole: 'owner' | 'admin' | null; outranksSite: boolean }>();
  if (userIds.length === 0) return out;
  const ids = [...userIds];
  const [site] = await db.select({ organizationId: sites.organizationId }).from(sites)
    .where(eq(sites.id, siteId)).limit(1);
  const orgRows = site?.organizationId
    ? await db.select({ userId: organizationMembers.userId, role: organizationMembers.role })
      .from(organizationMembers)
      .where(and(
        eq(organizationMembers.organizationId, site.organizationId),
        inArray(organizationMembers.userId, ids),
        inArray(organizationMembers.role, ['owner', 'admin']),
      ))
    : [];
  const orgRole = new Map(orgRows.map((r) => [r.userId, r.role as 'owner' | 'admin']));
  const bootstrapRows = await db.select({ id: users.id }).from(users)
    .where(and(inArray(users.id, ids), eq(users.isBootstrap, true)));
  const bootstrap = new Set(bootstrapRows.map((r) => r.id));
  for (const id of ids) {
    const organizationRole = orgRole.get(id) ?? null;
    out.set(id, { organizationRole, outranksSite: organizationRole !== null || bootstrap.has(id) });
  }
  return out;
}

/**
 * Check a change to `targetUserId`'s membership in the active site. `null`
 * when allowed. `statusChange` is true only when the status actually changes.
 */
export async function checkMemberChange(
  c: Context<AppEnv>,
  input: { targetUserId: string; roleId?: string | null; statusChange?: boolean },
): Promise<DelegationRefusal | null> {
  const siteId = c.get('siteId');
  const db = systemDbFor(c);
  if (typeof input.roleId === 'string' && !(await roleBelongsToSite(db, siteId, input.roleId))) {
    return 'ROLE_NOT_IN_SITE';
  }
  if ((await delegationTier(c)) === 'organization') return null;
  if (await outranksSite(db, input.targetUserId, siteId)) return 'OUTRANKS_SCOPE';
  if (input.statusChange && (await belongsToOtherSite(db, input.targetUserId, siteId))) {
    return 'STATUS_OUTSIDE_SCOPE';
  }
  return null;
}
