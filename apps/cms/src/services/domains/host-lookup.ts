import { and, eq } from 'drizzle-orm';
import { siteDomains, type Database } from '@lumibase/database';
import { isPlatformHost, isPlausibleHostname, type PlatformHostEnv } from './platform-hosts';

/**
 * The site an active domain routes to, read from `site_domains` (the source of
 * truth behind the `site-host:` cache).
 *
 * Exception to CLAUDE.md rule 2 (every query filters on `site_id`): this is the
 * host → site lookup that *produces* the site id, so it has none to filter on
 * and reads across sites by nature. It needs a connection that sees every
 * site's rows (`systemDbFor(c)`), returns only the site id, and is recorded in
 * `__tests__/site-domains-scope.wiring.test.ts`.
 *
 * Platform hosts (reserved labels, the instance's own public and Studio
 * hosts) and anything that is not a hostname never reach the database.
 */
export async function lookupActiveDomainSite(
  db: Database,
  hostname: string,
  env?: PlatformHostEnv,
): Promise<string | null> {
  const host = hostname.trim().toLowerCase();
  if (!isPlausibleHostname(host) || isPlatformHost(host, env)) return null;
  const [row] = await db
    .select({ siteId: siteDomains.siteId })
    .from(siteDomains)
    .where(and(eq(siteDomains.hostname, host), eq(siteDomains.status, 'active')))
    .limit(1);
  return row?.siteId ?? null;
}
