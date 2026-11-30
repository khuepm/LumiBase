import { formatSafeError } from '@lumibase/contracts/utils';
import { siteDomains } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import type postgres from 'postgres';
import { databaseSeamEnabled, resolveHostSiteViaResolver } from '../../platform/database';
import { isValidSiteId } from '../identifier-guard';
import { hostKey, putHostMapping } from './host-cache';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnySql = postgres.Sql<any>;

/**
 * Host → site lookup with a read-through on a cache miss.
 *
 * The `site-host:<fqdn>` entry (`host-cache.ts`) is written when a domain
 * becomes active, but it expires (24h) and a cache can be flushed, so a miss
 * does not mean "no such domain". On a miss this module asks the authoritative
 * source once and re-populates the cache:
 *
 *  - No database resolver: the `lumibase_site_domains` row for the hostname
 *    with `status = 'active'`, read on the runtime's system connection (the
 *    table is RLS-scoped per site and the site is what we are looking for).
 *  - Resolver registered: the domain table may live on any target, so only
 *    `DatabaseResolver.resolveHost` is asked. Without it nothing is queried
 *    and a miss stays a miss (the request then needs `X-Lumi-Site`).
 *
 * A confirmed miss is remembered for {@link MISS_TTL_SECONDS} (a tombstone on
 * the same key, overwritten when the domain becomes active), so unknown hosts
 * do not reach the database on every request. A lookup failure is logged and
 * answers "no site" without a tombstone.
 */

/** Tombstone TTL (seconds) for a host that maps to no active domain. */
export const MISS_TTL_SECONDS = 60;

export type HostSiteLookup = (hostname: string) => Promise<string | null>;

type LookupRuntime = Pick<RuntimeContext, 'cache'> & Partial<Pick<RuntimeContext, 'database'>>;

async function authoritativeSite(
  runtime: LookupRuntime,
  host: string,
  requestId: string | null,
): Promise<{ siteId: string | null } | 'unknown'> {
  if (databaseSeamEnabled()) {
    const answer = await resolveHostSiteViaResolver({ runtime: runtime as RuntimeContext, requestId }, host);
    return answer ?? 'unknown';
  }
  const database = runtime.database;
  if (!database) return 'unknown';
  const db = drizzle(database.getSystemConnection() as AnySql);
  const [row] = await db
    .select({ siteId: siteDomains.siteId })
    .from(siteDomains)
    .where(and(eq(siteDomains.hostname, host), eq(siteDomains.status, 'active')))
    .limit(1);
  return { siteId: row?.siteId ?? null };
}

/**
 * The site `hostname` (lower-cased, no port) belongs to, or `null`. Reads the
 * cache first; see the module doc for what happens on a miss.
 */
export async function resolveHostSite(
  runtime: LookupRuntime | undefined,
  hostname: string,
  requestId: string | null = null,
): Promise<string | null> {
  const host = hostname.trim().toLowerCase();
  if (!host || !runtime?.cache) return null;
  const cache = runtime.cache;
  const entry = await cache.getEntry<string>(hostKey(host));
  if (entry.state === 'hit') return typeof entry.value === 'string' && entry.value ? entry.value : null;
  if (entry.state === 'negative') return null;

  let answer: { siteId: string | null } | 'unknown';
  try {
    answer = await authoritativeSite(runtime, host, requestId);
  } catch (err) {
    console.error('[lumibase-cms] host lookup failed', { host, requestId, err: formatSafeError(err) });
    return null;
  }
  if (answer === 'unknown') return null;
  if (answer.siteId !== null && !isValidSiteId(answer.siteId)) {
    console.error('[lumibase-cms] host lookup returned an invalid site id; ignored', { host, requestId });
    return null;
  }
  try {
    if (answer.siteId) await putHostMapping(cache, host, answer.siteId);
    else await cache.setNegative(hostKey(host), { ttl: MISS_TTL_SECONDS });
  } catch {
    // The answer stands without the cache write.
  }
  return answer.siteId;
}

/** A lookup bound to one request's runtime, for `withTenant` and CORS. */
export function hostSiteLookup(runtime: LookupRuntime | undefined, requestId: string | null): HostSiteLookup {
  return (hostname) => resolveHostSite(runtime, hostname, requestId);
}
