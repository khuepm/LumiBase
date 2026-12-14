/**
 * Bulk "does this site have an account for this email?" backed by the runtime's
 * Bloom filter (#1183).
 *
 * One filter per site, keyed by `users.email_canonical`, so an answer never
 * reveals accounts of another site. A filter miss answers "no account" without
 * an account lookup; a hit is confirmed against Postgres. Postgres stays the
 * source of truth: whenever the filter cannot be trusted (feature off, backend
 * missing, none built, built under another email identity mode, or not synced
 * recently) every address is looked up in the database.
 *
 * Writers call {@link noteSiteMembers} after their transaction commits. A write
 * that misses the filter (Redis outage, crash, raw SQL) is picked up by the
 * hourly sweep in `sweep.ts`.
 */
import { and, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { users, userSites, type Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { Context } from 'hono';

import type { AppEnv } from '../../env';
import { accountFilterChecksTotal, accountFilterWriteFailuresTotal } from '../../routes/metrics';
import { canonicalEmail } from '../email-identity/normalize';
import { loadEmailIdentityMode } from '../email-identity/service';
import { accountFilterKey, activeFilter, MAX_SYNC_AGE_MS, type AccountFilterEnv } from './config';

type FilterRuntime = Pick<RuntimeContext, 'membershipFilter'>;

export interface AccountFilterDeps {
  db: Database;
  runtime: FilterRuntime | null | undefined;
  env: AccountFilterEnv | undefined;
}

export interface AccountCheckResult {
  /** One entry per requested email, in order. */
  exists: boolean[];
  /** `filter` when misses were answered without a lookup, `database` otherwise. */
  source: 'filter' | 'database';
}

/** Canonical keys among `keys` that belong to a non-deleted member of `siteId`. */
async function confirm(db: Database, siteId: string, keys: readonly string[]): Promise<Set<string>> {
  if (keys.length === 0) return new Set();
  const list = [...keys];
  const key = sql<string>`coalesce(${users.emailCanonical}, lower(${users.email}))`;
  const rows = await db
    .select({ key })
    .from(users)
    .innerJoin(userSites, eq(userSites.userId, users.id))
    .where(
      and(
        eq(userSites.siteId, siteId),
        ne(users.status, 'deleted'),
        or(inArray(users.emailCanonical, list), and(isNull(users.emailCanonical), inArray(sql`lower(${users.email})`, list))),
      ),
    );
  return new Set(rows.map((row) => row.key));
}

export async function checkSiteAccounts(
  deps: AccountFilterDeps,
  siteId: string,
  emails: readonly string[],
  now: number = Date.now(),
): Promise<AccountCheckResult> {
  const mode = await loadEmailIdentityMode(deps.db);
  const keys = emails.map((email) => canonicalEmail(email, mode));
  const unique = [...new Set(keys)];

  let candidates: string[] | null = null;
  try {
    const active = await activeFilter(deps.runtime, deps.env);
    const check = await active?.filter.mightContain(accountFilterKey(siteId), unique);
    if (check && check.tag === mode && now - check.syncedAt <= MAX_SYNC_AGE_MS) {
      candidates = unique.filter((_, i) => check.mightContain[i]);
    }
  } catch (err) {
    console.warn('[account-filter] check fell back to the database', formatSafeError(err));
  }

  const found = await confirm(deps.db, siteId, candidates ?? unique);
  if (candidates) {
    accountFilterChecksTotal.inc({ result: 'miss' }, unique.length - candidates.length);
    accountFilterChecksTotal.inc({ result: 'hit' }, found.size);
    accountFilterChecksTotal.inc({ result: 'false_positive' }, candidates.length - found.size);
  } else {
    accountFilterChecksTotal.inc({ result: 'fallback' }, unique.length);
  }
  return { exists: keys.map((key) => found.has(key)), source: candidates ? 'filter' : 'database' };
}

/**
 * Add members to the site's filter. Call it after the membership or email change
 * has committed: an add made before the commit can be dropped by a rebuild that
 * does not see the row yet. Never throws.
 */
export async function noteSiteMembers(
  deps: AccountFilterDeps,
  siteId: string,
  userIds: readonly string[],
): Promise<void> {
  if (userIds.length === 0) return;
  try {
    const active = await activeFilter(deps.runtime, deps.env);
    if (!active) return;
    const rows = await deps.db
      .select({ key: sql<string>`coalesce(${users.emailCanonical}, lower(${users.email}))` })
      .from(users)
      .where(inArray(users.id, [...userIds]));
    await active.filter.add(accountFilterKey(siteId), rows.map((row) => row.key));
  } catch (err) {
    accountFilterWriteFailuresTotal.inc();
    console.error('[account-filter] add failed; the hourly sweep will retry', formatSafeError(err));
  }
}

/** {@link noteSiteMembers} with the request's database, runtime and site. */
export function noteRequestMembers(c: Context<AppEnv>, userIds: readonly string[]): Promise<void> {
  return noteSiteMembers(
    { db: c.get('db'), runtime: c.get('runtime'), env: c.env as unknown as AccountFilterEnv },
    c.get('siteId'),
    userIds,
  );
}
