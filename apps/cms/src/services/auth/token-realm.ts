import type { Context } from 'hono';
import { and, eq } from 'drizzle-orm';
import { roles, userSites } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { systemDbFor } from '../../middleware/db';
import { organizationRoleExpression, organizationRoleForSite } from '../organization-access';
import { TOKEN_AUDIENCE } from './token-audience';
import { isPooledAccount } from './identity-pool';

/**
 * Roles and token audience an account has on a site right now, or null when it
 * has no access there. Live organization authority counts even when the user
 * also has a weaker direct site role; the bootstrap admin needs no membership.
 *
 * An account outside the default identity pool (#1202) is an end user of a
 * pooled site: it always gets the `frontend` audience and only its membership
 * role, never an inherited organization role or Studio access.
 */
export async function resolveTokenRealm(
  c: Context<AppEnv>,
  user: { id: string; isBootstrap: boolean; poolId?: string | null },
  siteId: string,
): Promise<{ roles: string[]; audience: string } | null> {
  if (isPooledAccount(user)) {
    const [member] = await systemDbFor(c)
      .select({ roleId: userSites.roleId })
      .from(userSites)
      .where(and(eq(userSites.userId, user.id), eq(userSites.siteId, siteId)))
      .limit(1);
    if (!member) return null;
    return { roles: [member.roleId ?? 'member'], audience: TOKEN_AUDIENCE.frontend };
  }
  const [membership] = await systemDbFor(c)
    .select({ roleId: userSites.roleId, organizationRole: organizationRoleExpression(user.id, siteId) })
    .from(userSites)
    .where(and(eq(userSites.userId, user.id), eq(userSites.siteId, siteId)))
    .limit(1);
  const inherited = !user.isBootstrap && (membership?.organizationRole === 'owner' || membership?.organizationRole === 'admin'
    || (!membership && await organizationRoleForSite(systemDbFor(c), user.id, siteId)));
  if (!membership && !user.isBootstrap && !inherited) return null;

  let appAccess = user.isBootstrap || Boolean(inherited);
  if (!appAccess && membership?.roleId) {
    const [roleRow] = await c.get('db')
      .select({ appAccess: roles.appAccess })
      .from(roles)
      .where(and(eq(roles.id, membership.roleId), eq(roles.siteId, siteId)))
      .limit(1);
    appAccess = roleRow?.appAccess ?? false;
  }
  return {
    roles: user.isBootstrap || inherited ? ['admin'] : [membership?.roleId ?? 'member'],
    audience: appAccess ? TOKEN_AUDIENCE.studio : TOKEN_AUDIENCE.frontend,
  };
}
