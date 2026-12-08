import { organizations, type Database } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import { eq } from 'drizzle-orm';
import { siteOrganizationId } from '../../services/domains/site-organization-cache';
import { organizationDefaultable, RELEASE_FLAGS, type ReleaseFlagDefinition } from './registry';
import { asRecord } from './storage';

/**
 * Organization defaults for release flags (#869 task 13).
 *
 * An organization owner or admin can say what a released `siteToggle` flag
 * does on the organization's sites that never chose. The default sits between
 * the site's own choice and the flag's `siteDefault` (see `./resolver`); it
 * can never release a feature, and it never overrides a site admin's choice.
 *
 * Resource classification (DoD §2b): **per organization**. The defaults live
 * in `lumibase_organizations.settings.releaseFlags` (one object, flag key →
 * boolean) — the same JSON that already holds organization-level settings
 * such as `contentOs.mcp.allowOrganizationTools`, so no migration is needed.
 * They are cached under `release-flags:org:v1:{organizationId}`; the key
 * carries the organization id and nothing else, and every write path rewrites
 * or deletes it.
 */

/** Field of `organizations.settings` holding the defaults. */
export const ORGANIZATION_RELEASE_FLAGS_FIELD = 'releaseFlags';

const ORG_CACHE_TTL_SECONDS = 60;
const LAST_READ_LIMIT = 256;

export const organizationReleaseCacheKey = (organizationId: string) => `release-flags:org:v1:${organizationId}`;

/**
 * The defaults stored in an organization's `settings`, keeping only booleans
 * for flags an organization may default. `PATCH /orgs/:orgId` merges arbitrary
 * JSON into `settings`, so this parser — not the writer — is what guarantees
 * that a stray value can neither name a legacy switch nor carry a non-boolean.
 */
export function parseOrganizationReleaseValues(
  organizationSettings: unknown,
  registry: ReadonlyMap<string, ReleaseFlagDefinition> = RELEASE_FLAGS,
): Record<string, boolean> {
  const stored = asRecord(asRecord(organizationSettings)[ORGANIZATION_RELEASE_FLAGS_FIELD]);
  const out: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(stored)) {
    const def = registry.get(key);
    if (def && organizationDefaultable(def) && typeof value === 'boolean') out[key] = value;
  }
  return out;
}

/**
 * Last defaults this process read per organization. A failed read answers
 * these rather than `{}`, so a transient database or cache error does not
 * silently switch a feature off for every site that inherits it. Bounded.
 */
const lastRead = new Map<string, Record<string, boolean>>();

function remember(organizationId: string, values: Record<string, boolean>): void {
  lastRead.delete(organizationId);
  if (lastRead.size >= LAST_READ_LIMIT) {
    const oldest = lastRead.keys().next().value;
    if (oldest !== undefined) lastRead.delete(oldest);
  }
  lastRead.set(organizationId, values);
}

/** The organization's defaults, uncached. Throws on a database error. */
export async function readOrganizationReleaseValues(
  systemDb: Database,
  organizationId: string,
  registry: ReadonlyMap<string, ReleaseFlagDefinition> = RELEASE_FLAGS,
): Promise<Record<string, boolean>> {
  const [row] = await systemDb
    .select({ settings: organizations.settings })
    .from(organizations)
    .where(eq(organizations.id, organizationId))
    .limit(1);
  return parseOrganizationReleaseValues(row?.settings, registry);
}

/** The organization's defaults, cached for 60 s. Never throws. */
export async function loadOrganizationReleaseValues(
  systemDb: Database,
  cache: CacheProvider | null | undefined,
  organizationId: string,
  registry: ReadonlyMap<string, ReleaseFlagDefinition> = RELEASE_FLAGS,
): Promise<Record<string, boolean>> {
  const key = organizationReleaseCacheKey(organizationId);
  if (cache) {
    try {
      const cached = await cache.get<Record<string, unknown>>(key);
      if (cached) return parseOrganizationReleaseValues({ [ORGANIZATION_RELEASE_FLAGS_FIELD]: cached }, registry);
    } catch {
      // Cache outage → read the database.
    }
  }
  let values: Record<string, boolean>;
  try {
    values = await readOrganizationReleaseValues(systemDb, organizationId, registry);
  } catch (err) {
    console.warn('[release-flags] could not read organization defaults', formatSafeError(err));
    return lastRead.get(organizationId) ?? {};
  }
  remember(organizationId, values);
  if (cache) {
    try {
      await cache.set(key, JSON.stringify(values), { ttl: ORG_CACHE_TTL_SECONDS });
    } catch {
      // Best effort.
    }
  }
  return values;
}

/**
 * Defaults of the organization that owns `siteId`, or `{}` when the owner
 * cannot be named. The site → organization lookup is the shared cached one
 * (`site-organization-cache`); a stale owner after a transfer lives at most
 * that cache's TTL, which only delays which default a never-chosen site
 * inherits — it is attribution, not authorization.
 */
export async function loadSiteOrganizationReleaseValues(
  systemDb: Database,
  cache: CacheProvider | null | undefined,
  siteId: string,
  registry: ReadonlyMap<string, ReleaseFlagDefinition> = RELEASE_FLAGS,
): Promise<Record<string, boolean>> {
  if (![...registry.values()].some(organizationDefaultable)) return {};
  const organizationId = await siteOrganizationId(systemDb, cache ?? undefined, siteId);
  if (!organizationId) return {};
  return loadOrganizationReleaseValues(systemDb, cache, organizationId, registry);
}

/** Drop the cached defaults, e.g. after a generic `PATCH /orgs/:orgId`. */
export async function invalidateOrganizationReleaseValues(
  cache: CacheProvider | null | undefined,
  organizationId: string,
): Promise<void> {
  lastRead.delete(organizationId);
  if (!cache) return;
  try {
    await cache.delete(organizationReleaseCacheKey(organizationId));
  } catch (err) {
    console.warn('[release-flags] organization cache delete failed; relying on TTL', formatSafeError(err));
  }
}

/**
 * Merge `changes` (flag key → boolean, `null` clears) into the organization's
 * defaults and return what is stored afterwards, or `null` when the
 * organization does not exist. The row is locked for the read-modify-write so
 * two admins changing different flags at once never lose each other's
 * change, and other fields of `settings` are left untouched. The result is
 * written through to the cache.
 *
 * The caller validates the keys (`organizationDefaultable`); this function
 * stores whatever it is given.
 */
export async function saveOrganizationReleaseValues(
  systemDb: Database,
  cache: CacheProvider | null | undefined,
  organizationId: string,
  changes: Readonly<Record<string, boolean | null>>,
  registry: ReadonlyMap<string, ReleaseFlagDefinition> = RELEASE_FLAGS,
): Promise<Record<string, boolean> | null> {
  const stored = await systemDb.transaction(async (tx) => {
    const [current] = await tx
      .select({ settings: organizations.settings })
      .from(organizations)
      .where(eq(organizations.id, organizationId))
      .for('update');
    if (!current) return null;
    const settingsObject = asRecord(current.settings);
    const next: Record<string, unknown> = { ...asRecord(settingsObject[ORGANIZATION_RELEASE_FLAGS_FIELD]) };
    for (const [key, value] of Object.entries(changes)) {
      if (value === null) delete next[key];
      else next[key] = value;
    }
    await tx
      .update(organizations)
      .set({ settings: { ...settingsObject, [ORGANIZATION_RELEASE_FLAGS_FIELD]: next }, updatedAt: new Date() })
      .where(eq(organizations.id, organizationId));
    return parseOrganizationReleaseValues({ [ORGANIZATION_RELEASE_FLAGS_FIELD]: next }, registry);
  });
  if (!stored) return null;
  remember(organizationId, stored);
  if (cache) {
    try {
      await cache.set(organizationReleaseCacheKey(organizationId), JSON.stringify(stored), {
        ttl: ORG_CACHE_TTL_SECONDS,
      });
    } catch (err) {
      console.warn('[release-flags] organization cache write failed; relying on TTL', formatSafeError(err));
      try {
        await cache.delete(organizationReleaseCacheKey(organizationId));
      } catch {
        // The TTL bounds the stale copy.
      }
    }
  }
  return stored;
}

/** Test hook: forget the process-level last-read defaults. */
export function resetOrganizationReleaseStateForTests(): void {
  lastRead.clear();
}
