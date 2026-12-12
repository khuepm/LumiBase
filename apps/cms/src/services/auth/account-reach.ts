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

import { eq } from 'drizzle-orm';
import { organizationMembers, userSites, type Database } from '@lumibase/database';

import { organizationRoleForSite } from '../organization-access';

export type AccountReach =
  /** No access to this site. */
  | 'none'
  /** This site only: the site admin gains nothing beyond it from the link. */
  | 'site'
  /** This site and more: the link must not pass through the site. */
  | 'instance';

/** Looked up for an unknown address, so it costs the same queries as a known one. */
const NO_USER = { id: '', isBootstrap: false };

/**
 * @param systemDb cross-site reads: pass `systemDbFor(c)`, never the
 *   site-scoped request db, or other sites' memberships may be invisible.
 */
export async function accountReach(
  systemDb: Database,
  user: { readonly id: string; readonly isBootstrap: boolean } | undefined,
  siteId: string,
): Promise<AccountReach> {
  const { id, isBootstrap } = user ?? NO_USER;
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
