import type { CacheProvider } from '@lumibase/runtime';

/**
 * Hostname → siteId map used by the tenant middleware to resolve a request by
 * its full `Host` header. Written when a `site_domains` row reaches `active`
 * (custom domains after SSL is live; free subdomains immediately), deleted when
 * the domain is removed.
 *
 * Keyed by the exact lowercased FQDN so both `acme.com` and `blog.lumibase.dev`
 * resolve the same way — this is the source of truth for host routing, distinct
 * from the legacy `site-domain:<label>` subdomain map.
 */

const PREFIX = 'site-host:';

export function hostKey(hostname: string): string {
  return `${PREFIX}${hostname.trim().toLowerCase()}`;
}

export async function putHostMapping(
  cache: CacheProvider,
  hostname: string,
  siteId: string,
): Promise<void> {
  // No expiry: the mapping is deleted explicitly when the domain is removed
  // (`routes/domains.ts`). It used to expire after 24h, and nothing rewrote it
  // while the domain stayed the same, so hosts stopped resolving after a day.
  // The `site_domains` fallback below only sees sites on the default database,
  // so for a site on its own database (#1110) this entry is the only route.
  await cache.set(hostKey(hostname), siteId);
}

export async function getHostMapping(
  cache: CacheProvider,
  hostname: string,
): Promise<string | null> {
  // Stored bare; an all-digit site id reads back as a JSON number.
  const siteId = await cache.get<unknown>(hostKey(hostname));
  return siteId === null || siteId === undefined ? null : String(siteId);
}

export async function deleteHostMapping(cache: CacheProvider, hostname: string): Promise<void> {
  await cache.delete(hostKey(hostname));
}

/** Seconds an unknown host is remembered as unknown (the KV minimum is 60). */
const NEGATIVE_TTL_SECONDS = 60;

/**
 * Resolve a host to its site: the cached mapping, or on a miss the active
 * `site_domains` row, which then refills the cache.
 *
 * The fallback covers a mapping that was evicted (Redis under memory
 * pressure) or written with the old 24h expiry. It reads the default
 * database, so it finds sites there; a site on its own database (#1110)
 * relies on the mapping, which no longer expires (rewrite a lost one with
 * `POST /api/v1/domains/:id/verify`). A host with no active domain is
 * remembered as unknown for a minute.
 *
 * `lookup` answers the database's view: a site id, `null` for "no active
 * domain", or throws when the database cannot be read. A failed lookup is not
 * cached and resolves to `null` (the caller answers as for an unknown host).
 *
 * `allowLookup` is the brake on unauthenticated lookups: it runs only on a
 * cache miss, and when it answers false the host resolves to `null` with no
 * query and no cache write, so a client cannot turn a stream of made-up hosts
 * into database round-trips and cache writes.
 */
export async function resolveHostSite(
  cache: CacheProvider,
  hostname: string,
  lookup: (hostname: string) => Promise<string | null>,
  allowLookup?: () => Promise<boolean>,
): Promise<string | null> {
  const key = hostKey(hostname);
  const entry = await cache.getEntry<unknown>(key);
  if (entry.state === 'hit') {
    return entry.value === null || entry.value === undefined ? null : String(entry.value);
  }
  if (entry.state === 'negative') return null;
  if (allowLookup && !(await allowLookup().catch(() => true))) return null;
  let siteId: string | null;
  try {
    siteId = await lookup(hostname.trim().toLowerCase());
  } catch {
    return null;
  }
  if (entry.state === 'unavailable') return siteId;
  if (siteId) await putHostMapping(cache, hostname, siteId).catch(() => undefined);
  else await cache.setNegative(key, { ttl: NEGATIVE_TTL_SECONDS }).catch(() => undefined);
  return siteId;
}
