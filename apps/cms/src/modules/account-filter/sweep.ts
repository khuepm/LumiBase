/**
 * Hourly upkeep of the per-site account filters (#1183): builds missing ones,
 * rebuilds old, outgrown or re-keyed ones, and otherwise catches up on members
 * written since the last pass.
 *
 * Overlap-safe without a leader lock: `beginRebuild` grants one rebuild per site
 * and adds are idempotent.
 */
import { and, asc, eq, gt, ne, or, sql, type SQL } from 'drizzle-orm';
import { users, userSites, type Database } from '@lumibase/database';
import type { MembershipFilterInfo, MembershipFilterProvider, RuntimeContext } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';

import { accountFilterFillRatio, accountFilterOldestBuild } from '../../routes/metrics';
import { canonicalEmail, type EmailIdentityMode } from '../email-identity/normalize';
import { loadEmailIdentityMode } from '../email-identity/service';
import { siteScopeWhere, type SiteScope } from '../../platform/site-scope';
import { accountFilterKey, activeFilter, type AccountFilterConfig, type AccountFilterEnv } from './config';

const PAGE = 20_000;
const MIN_CAPACITY = 1_000;
const REBUILD_LEASE_MS = 2 * 60 * 60 * 1000;
/** Re-read this much before the last sync: rows are stamped at transaction start but appear at commit. */
const SYNC_OVERLAP_MS = 10 * 60 * 1000;

export interface AccountFilterSweepSummary {
  rebuilt: number;
  synced: number;
  failed: number;
}

/** Twice the current membership, so a site can double between rebuilds at the target error rate. */
function capacityFor(members: number, config: AccountFilterConfig): number {
  return Math.min(config.maxCapacity, Math.max(MIN_CAPACITY, members * 2));
}

function needsRebuild(
  info: MembershipFilterInfo | null,
  mode: EmailIdentityMode,
  members: number,
  config: AccountFilterConfig,
  now: number,
): boolean {
  if (!info || info.tag !== mode || info.errorRate !== config.errorRate) return true;
  if (now - info.builtFrom >= config.rebuildMs) return true;
  // Past half full the error rate exceeds its target; rebuild only if a larger filter is allowed.
  return info.fillRatio > 0.5 && capacityFor(members, config) > info.capacity;
}

/**
 * Keyset scan of a site's member keys, in pages. Deleting an account keeps its
 * row, address and memberships; it is final, so its key is left out.
 */
async function* memberKeys(
  db: Database,
  siteId: string,
  mode: EmailIdentityMode,
  changed?: SQL,
): AsyncGenerator<string[]> {
  let cursor = '';
  for (;;) {
    const rows = await db
      .select({ id: userSites.userId, key: users.emailCanonical, email: users.email })
      .from(userSites)
      .innerJoin(users, eq(users.id, userSites.userId))
      .where(and(eq(userSites.siteId, siteId), ne(users.status, 'deleted'), gt(userSites.userId, cursor), changed))
      .orderBy(asc(userSites.userId))
      .limit(PAGE);
    if (rows.length > 0) yield rows.map((row) => row.key ?? canonicalEmail(row.email, mode));
    if (rows.length < PAGE) return;
    cursor = rows[rows.length - 1]!.id;
  }
}

/** Add members that joined, or whose account changed, since the last sync. */
async function catchUp(
  db: Database,
  filter: MembershipFilterProvider,
  siteId: string,
  mode: EmailIdentityMode,
  syncedAt: number,
  now: () => number,
): Promise<void> {
  const startedAt = now();
  const sinceMs = syncedAt - SYNC_OVERLAP_MS;
  // `joined_at` is always the database's `now()`, so compare on the database
  // clock; `updated_at` is written by either side, so take the earlier bound.
  const dbSince = sql`(now()::timestamp - make_interval(secs => ${Math.ceil((startedAt - sinceMs) / 1000)}))`;
  const appSince = sql`${new Date(sinceMs).toISOString().replace('Z', '')}::timestamp`;
  const changed = or(
    sql`${userSites.joinedAt} >= ${dbSince}`,
    sql`${users.updatedAt} >= least(${dbSince}, ${appSince})`,
  );
  for await (const keys of memberKeys(db, siteId, mode, changed)) await filter.add(accountFilterKey(siteId), keys);
  await filter.markSynced(accountFilterKey(siteId), startedAt);
}

async function rebuild(
  db: Database,
  filter: MembershipFilterProvider,
  siteId: string,
  mode: EmailIdentityMode,
  members: number,
  config: AccountFilterConfig,
  now: () => number,
): Promise<boolean> {
  const key = accountFilterKey(siteId);
  const startedAt = now();
  const token = await filter.beginRebuild(
    key,
    { capacity: capacityFor(members, config), errorRate: config.errorRate, tag: mode },
    { leaseMs: REBUILD_LEASE_MS },
  );
  if (!token) return false;
  try {
    for await (const keys of memberKeys(db, siteId, mode)) await filter.addToRebuild(key, token, keys);
    // A mode change re-keys every account; a scan that straddled it mixes both key formats.
    if ((await loadEmailIdentityMode(db)) !== mode) throw new Error('email identity mode changed during the rebuild');
    await filter.commitRebuild(key, token);
  } catch (err) {
    await filter.abortRebuild(key, token).catch(() => undefined);
    throw err;
  }
  await catchUp(db, filter, siteId, mode, startedAt, now);
  return true;
}

export async function sweepAccountFilters(deps: {
  db: Database;
  runtime: Pick<RuntimeContext, 'membershipFilter'>;
  env: AccountFilterEnv | undefined;
  now?: () => number;
  /** Sites this pass may touch when a database resolver routes sites (#1110); all when unset. */
  scope?: SiteScope;
}): Promise<AccountFilterSweepSummary> {
  const { db, now = Date.now } = deps;
  const summary: AccountFilterSweepSummary = { rebuilt: 0, synced: 0, failed: 0 };
  const active = await activeFilter(deps.runtime, deps.env);
  if (!active) return summary;
  const { filter, config } = active;

  const mode = await loadEmailIdentityMode(db);
  // Cross-site by design: this is the instance's maintenance job. Every read below is per site.
  const sites = await db
    // A filtered count, so a site whose last member was deleted is still rebuilt.
    .select({ siteId: userSites.siteId, members: sql<number>`count(*) filter (where ${users.status} <> 'deleted')::int` })
    .from(userSites)
    .innerJoin(users, eq(users.id, userSites.userId))
    .where(siteScopeWhere(userSites.siteId, deps.scope))
    .groupBy(userSites.siteId);

  let maxFill = 0;
  let oldestBuild = Infinity;
  for (const { siteId, members } of sites) {
    try {
      const key = accountFilterKey(siteId);
      let info = await filter.info(key);
      if (needsRebuild(info, mode, members, config, now())) {
        if (await rebuild(db, filter, siteId, mode, members, config, now)) summary.rebuilt += 1;
        info = await filter.info(key);
      } else if (info) {
        await catchUp(db, filter, siteId, mode, info.syncedAt, now);
        summary.synced += 1;
      }
      if (info) {
        maxFill = Math.max(maxFill, info.fillRatio);
        oldestBuild = Math.min(oldestBuild, info.builtFrom);
      }
    } catch (err) {
      summary.failed += 1;
      console.error('[account-filter] upkeep failed for a site', JSON.stringify({ siteId }), formatSafeError(err));
    }
  }
  accountFilterFillRatio.set(maxFill);
  if (Number.isFinite(oldestBuild)) accountFilterOldestBuild.set(oldestBuild / 1000);
  return summary;
}
