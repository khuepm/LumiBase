import type { RateLimiterProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';

/** The numbers an operator can set for forms (E07 R5). `0` turns a limit off. */

type Env = Partial<AppEnv['Bindings']> | undefined;

/** A whole number ≥ 0 from an environment variable, or the default when it is absent or unusable. */
function limitFrom(value: string | undefined, fallback: number): number {
  const n = value === undefined || value === '' ? NaN : Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export const DAY_S = 86_400;
export const HOUR_S = 3_600;
const KIB = 1_024;
const MIN_BODY = KIB;
const MAX_BODY = 256 * KIB;
/** One address may use at most this part of the site's daily limit. */
const IP_SHARE = 10;

export const submitIpLimit = (env: Env) => limitFrom(env?.LUMIBASE_FORMS_RATE_LIMIT, 20);
export const submitFormLimit = (env: Env) => limitFrom(env?.LUMIBASE_FORMS_FORM_RATE_LIMIT, 300);
export const readIpLimit = (env: Env) => limitFrom(env?.LUMIBASE_FORMS_READ_RATE_LIMIT, 120);
/** Submissions stored per site and day. */
export const siteDailyLimit = (env: Env) => limitFrom(env?.LUMIBASE_FORMS_SITE_DAILY_LIMIT, 5_000);
export const siteDailyIpLimit = (env: Env) => Math.ceil(siteDailyLimit(env) / IP_SHARE);
/** Notification emails per form and hour. */
export const notifyHourlyLimit = (env: Env) => limitFrom(env?.LUMIBASE_FORMS_NOTIFY_HOURLY_LIMIT, 60);
/** Largest submission body. It cannot be turned off, only moved between 1 KiB and 256 KiB. */
export const bodyLimit = (env: Env) => Math.min(MAX_BODY, Math.max(MIN_BODY, limitFrom(env?.LUMIBASE_FORMS_MAX_BODY_BYTES, 64 * KIB)));

/**
 * The limiter for the anonymous write. A count kept in the memory of one
 * instance bounds nothing where there are many, so it is an error here, which
 * the caller answers like a limiter that is down: `503`, nothing stored.
 */
export const sharedOnly = (limiter: RateLimiterProvider | undefined): RateLimiterProvider | undefined =>
  limiter && {
    consume: async (key, limit, windowSeconds) => {
      const result = await limiter.consume(key, limit, windowSeconds);
      if (result.perInstance) throw new Error('The rate limiter counted in the memory of this instance.');
      return result;
    },
  };
