import { and, eq } from 'drizzle-orm';
import { siteDomains, type Database } from '@lumibase/database';

/**
 * The site an active domain routes to, read from `site_domains` (the source of
 * truth behind the `site-host:` cache). Needs a connection that sees every
 * site's rows: a hostname lookup is across sites by nature.
 */
export async function lookupActiveDomainSite(db: Database, hostname: string): Promise<string | null> {
  const [row] = await db
    .select({ siteId: siteDomains.siteId })
    .from(siteDomains)
    .where(and(eq(siteDomains.hostname, hostname), eq(siteDomains.status, 'active')))
    .limit(1);
  return row?.siteId ?? null;
}
