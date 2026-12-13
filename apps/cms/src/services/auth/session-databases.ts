/**
 * Every database that can hold a session of one account (#1110).
 *
 * Refresh tokens are site data, so with a database resolver registered an
 * account that belongs to several sites has sessions in several databases. A
 * password reset or change must reach all of them: `/auth/refresh` signs the
 * new access token with the current version, so a token left alive on one
 * database carries a stolen session past the password change.
 *
 * Call it BEFORE the password is written. A site whose database cannot be
 * resolved rejects with `DatabaseUnavailableError` (503) while nothing has
 * changed yet, instead of reporting a reset that left sessions open.
 */
import { eq, inArray } from 'drizzle-orm';
import type { Context } from 'hono';
import { organizationMembers, sites, userSites, type Database } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { systemDbFor, systemDbsForSites } from '../../middleware/db';
import { databaseRoutingEnabled } from '../../middleware/db-routing';

export async function sessionDatabases(c: Context<AppEnv>, userId: string, siteId: string): Promise<Database[]> {
  const main = systemDbFor(c);
  if (!databaseRoutingEnabled()) return [main];
  const memberships = await main.select({ siteId: userSites.siteId }).from(userSites).where(eq(userSites.userId, userId));
  const inherited = await main
    .select({ siteId: sites.id })
    .from(sites)
    .where(
      inArray(
        sites.organizationId,
        main.select({ id: organizationMembers.organizationId }).from(organizationMembers).where(eq(organizationMembers.userId, userId)),
      ),
    );
  const groups = await systemDbsForSites(c, [siteId, ...memberships.map((m) => m.siteId), ...inherited.map((s) => s.siteId)]);
  return [...new Set([main, ...groups.map((g) => g.db)])];
}
