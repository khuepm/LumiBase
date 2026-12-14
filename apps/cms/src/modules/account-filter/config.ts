import type { MembershipFilterProvider, RuntimeContext } from '@lumibase/runtime';
import { hasMembershipFilter } from '@lumibase/runtime';

export interface AccountFilterConfig {
  /** Upper bound on the members one site's filter is sized for. */
  maxCapacity: number;
  errorRate: number;
  rebuildMs: number;
}

export type AccountFilterEnv = Record<string, unknown>;

/** Hourly sweep, so a filter this far behind missed at least two passes. */
export const MAX_SYNC_AGE_MS = 3 * 60 * 60 * 1000;

function positive(value: unknown, fallback: number): number {
  const n = Number(typeof value === 'string' && value.trim() !== '' ? value : NaN);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

/** Off unless `LUMIBASE_ACCOUNT_FILTER=true`: each site's filter takes memory and a periodic scan. */
export function accountFilterConfig(env: AccountFilterEnv | undefined): AccountFilterConfig | null {
  if (env?.LUMIBASE_ACCOUNT_FILTER !== 'true') return null;
  const errorRate = positive(env.LUMIBASE_ACCOUNT_FILTER_ERROR_RATE, 0.01);
  return {
    maxCapacity: Math.floor(positive(env.LUMIBASE_ACCOUNT_FILTER_CAPACITY, 10_000_000)) || 1,
    errorRate: errorRate < 1 ? errorRate : 0.01,
    rebuildMs: positive(env.LUMIBASE_ACCOUNT_FILTER_REBUILD_HOURS, 24) * 60 * 60 * 1000,
  };
}

/** The runtime's filter when the feature is on and the backend supports it. */
export async function activeFilter(
  runtime: Pick<RuntimeContext, 'membershipFilter'> | null | undefined,
  env: AccountFilterEnv | undefined,
): Promise<{ filter: MembershipFilterProvider; config: AccountFilterConfig } | null> {
  const config = accountFilterConfig(env);
  if (!config || !hasMembershipFilter(runtime)) return null;
  return (await runtime.membershipFilter.isAvailable()) ? { filter: runtime.membershipFilter, config } : null;
}

export function accountFilterKey(siteId: string): string {
  return `account:${siteId}`;
}
