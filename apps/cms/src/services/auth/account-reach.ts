/**
 * How far an account reaches, seen from one site.
 *
 * `users` is instance-global (ADR-011): one password opens every site the
 * account belongs to. An account link (password reset, e-mail verification) is
 * requested on ONE site, and by default it is delivered through things that
 * site's admin controls: the site URL and the site's e-mail template. So before
 * minting a link the caller has to know two things:
 *
 *   1. does the account have access to this site at all — same rules as
 *      `/auth/login`: membership, inherited organization owner/admin, or
 *      bootstrap admin;
 *   2. would the link open anything BEYOND this site. Membership alone does not
 *      answer that: a site admin can add any existing account to their own site
 *      (`POST /users/invite`) without its owner agreeing.
 */

import { and, eq, ne } from 'drizzle-orm';
import { organizationMembers, userSites, users, type Database } from '@lumibase/database';

import { organizationRoleForSite } from '../organization-access';

export type AccountReach =
  /** No access to this site. */
  | 'none'
  /** This site only: the site admin gains nothing beyond it from the link. */
  | 'site'
  /** This site and more: the link must not pass through the site. */
  | 'instance';

/** Looked up for an unknown address, so it costs the same queries as a known one. */
const NO_USER: { id: string; isBootstrap: boolean; poolId?: string | null } = { id: '', isBootstrap: false };

/**
 * @param systemDb cross-site reads: pass `systemDbFor(c)`, never the
 *   site-scoped request db, or other sites' memberships may be invisible.
 */
export async function accountReach(
  systemDb: Database,
  user: { readonly id: string; readonly isBootstrap: boolean; readonly poolId?: string | null } | undefined,
  siteId: string,
): Promise<AccountReach> {
  const { id, isBootstrap, poolId } = user ?? NO_USER;
  // An end user of a pooled site (#1202) reaches the sites of its pool by
  // membership only: never through an organization role or the bootstrap
  // flag, and never as `instance` (its links always go through the site).
  if (poolId && poolId !== '__default__') {
    const [member] = await systemDb
      .select({ siteId: userSites.siteId })
      .from(userSites)
      .where(and(eq(userSites.userId, id), eq(userSites.siteId, siteId)))
      .limit(1);
    return member ? 'site' : 'none';
  }
  const [memberships, organizations, inheritedRole] = await Promise.all([
    systemDb.select({ siteId: userSites.siteId }).from(userSites).where(eq(userSites.userId, id)),
    systemDb
      .select({ organizationId: organizationMembers.organizationId })
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, id)),
    organizationRoleForSite(systemDb, id, siteId),
  ]);

  const isMember = memberships.some((m) => m.siteId === siteId);
  if (!isMember && !inheritedRole && !isBootstrap) return 'none';

  const beyondSite =
    isBootstrap || organizations.length > 0 || memberships.some((m) => m.siteId !== siteId);
  return beyondSite ? 'instance' : 'site';
}

/**
 * Whether the account reaches anything BEYOND `siteId`: a membership of
 * another site, an organization membership (inherited owner/admin reach), or
 * the bootstrap admin. Unlike {@link accountReach} it does not require access
 * to `siteId` itself, so it also answers for an account that is not (yet) a
 * member: an invite, a SCIM write or an accept link issued by `siteId` must
 * never act on such an account through things that site's admin controls.
 *
 * @param systemDb cross-site reads: pass `systemDbFor(c)`, never the
 *   site-scoped request db — `lumibase_organization_members` is under RLS, so
 *   the request db would see no organization and answer `false`.
 */
export async function reachesBeyondSite(
  systemDb: Pick<Database, 'select'>,
  userId: string,
  siteId: string,
): Promise<boolean> {
  const [[account], [elsewhere], [organization]] = await Promise.all([
    systemDb.select({ isBootstrap: users.isBootstrap }).from(users).where(eq(users.id, userId)).limit(1),
    systemDb
      .select({ siteId: userSites.siteId })
      .from(userSites)
      .where(and(eq(userSites.userId, userId), ne(userSites.siteId, siteId)))
      .limit(1),
    systemDb
      .select({ organizationId: organizationMembers.organizationId })
      .from(organizationMembers)
      .where(eq(organizationMembers.userId, userId))
      .limit(1),
  ]);
  return account?.isBootstrap === true || elsewhere !== undefined || organization !== undefined;
}
