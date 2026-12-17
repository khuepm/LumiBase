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

/**
 * Per-host generation counter, bumped by every authoritative change to a
 * host's mapping ({@link putHostMapping}, {@link deleteHostMapping}).
 *
 * {@link resolveHostSite} refills the cache from the database on a miss. A
 * lookup that read the database BEFORE a domain was deleted or moved to
 * another site must not land in the cache AFTER that change, or it would bring
 * back the deleted mapping, or point the host at the old site, for as long as
 * the entry lives — and mappings no longer expire. No cache backend here
 * offers a conditional write (KV cannot), so the refill reads the generation
 * before the lookup and again after its write, and takes the write back when
 * the two differ.
 *
 * Read with `increment(key, 0)`: the counter lives where `increment` keeps it
 * (a Durable Object on Workers, not KV), so a plain `get` would not see it.
 */
const GEN_PREFIX = 'site-host-gen:';

/**
 * Seconds a generation counter lives. It must outlast any single lookup by a
 * wide margin; it expires so that requests on arbitrary `Host` headers do not
 * leave counters behind for ever.
 */
const GEN_TTL_SECONDS = 60 * 60 * 24 * 7; // 7d

function genKey(hostname: string): string {
  return `${GEN_PREFIX}${hostname.trim().toLowerCase()}`;
}

/** Current generation of a host's mapping. Rejects when the counter is unavailable. */
async function readGeneration(cache: CacheProvider, hostname: string): Promise<number> {
  return cache.increment(genKey(hostname), 0, { ttl: GEN_TTL_SECONDS });
}

/**
 * Advance a host's generation. A random step (not +1) keeps a counter that
 * expired and was recreated mid-lookup from landing on the value the lookup
 * read before. Best-effort: a counter that cannot be bumped still lets the
 * mapping change itself go through.
 */
async function bumpGeneration(cache: CacheProvider, hostname: string): Promise<void> {
  const step = 1 + Math.floor(Math.random() * 1_000_000);
  await cache.increment(genKey(hostname), step, { ttl: GEN_TTL_SECONDS }).catch(() => undefined);
}

export async function putHostMapping(
  cache: CacheProvider,
  hostname: string,
  siteId: string,
): Promise<void> {
  // Bump first: a refill that read the database before this change then sees
  // a different generation after its own write and takes that write back.
  await bumpGeneration(cache, hostname);
  // No expiry: the mapping is deleted explicitly when the domain is removed
  // (`routes/domains.ts`). It used to expire after 24h, and nothing rewrote it
  // while the domain stayed the same, so hosts stopped resolving after a day.
  // The `site_domains` fallback below reads the default database, where site
  // domains live as control plane, for every site including routed ones (#1110).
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
  await bumpGeneration(cache, hostname);
  await cache.delete(hostKey(hostname));
}

/** Seconds an unknown host is remembered as unknown (the KV minimum is 60). */
const NEGATIVE_TTL_SECONDS = 60;

/**
 * Resolve a host to its site: the cached mapping, or on a miss the active
 * `site_domains` row, which then refills the cache.
 *
 * The fallback covers a mapping that was evicted (Redis under memory
 * pressure) or written with the old 24h expiry. It reads `site_domains` on
 * the default database, where the domains routes keep every site's rows,
 * including a site on its own database (#1110). A host with no active domain
 * is remembered as unknown for a minute.
 *
 * `lookup` answers the database's view: a site id, `null` for "no active
 * domain", or throws when the database cannot be read. A failed lookup is not
 * cached and resolves to `null` (the caller answers as for an unknown host).
 *
 * A refill never outlives a concurrent delete or reassignment of the domain:
 * see {@link GEN_PREFIX}. When the generation counter cannot be read the
 * database answer is returned and nothing is cached.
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
  if (entry.state === 'unavailable') return lookupOrNull(lookup, hostname);
  let before: number;
  try {
    before = await readGeneration(cache, hostname);
  } catch {
    // No generation to compare against: answer from the database without
    // writing, rather than risk caching a lookup a change has overtaken.
    return lookupOrNull(lookup, hostname);
  }
  let siteId: string | null;
  try {
    siteId = await lookup(hostname.trim().toLowerCase());
  } catch {
    return null;
  }
  // Written directly, not through putHostMapping: that would bump the
  // generation and take this very write back. No expiry, as for putHostMapping.
  if (siteId) await cache.set(key, siteId).catch(() => undefined);
  else await cache.setNegative(key, { ttl: NEGATIVE_TTL_SECONDS }).catch(() => undefined);
  // A put or delete for this host since `before` means the lookup may predate
  // it: take the refill back. Deleting is always safe — the next request
  // misses and reads the database again; at worst it drops the change's own
  // fresh mapping, which that next lookup restores.
  const after = await readGeneration(cache, hostname).catch(() => Number.NaN);
  if (after !== before) await cache.delete(key).catch(() => undefined);
  return siteId;
}

async function lookupOrNull(
  lookup: (hostname: string) => Promise<string | null>,
  hostname: string,
): Promise<string | null> {
  try {
    return await lookup(hostname.trim().toLowerCase());
  } catch {
    return null;
  }
}
