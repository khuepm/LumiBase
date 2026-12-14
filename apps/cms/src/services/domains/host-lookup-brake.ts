import type { Context } from 'hono';
import type { AppEnv } from '../../env';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';
import { clientHashSecret, hashClientIdentifier } from '../client-ip-hash';

/**
 * Per-client-IP budget for unauthenticated database lookups that a request can
 * trigger before any rate limit runs: the host → site fallback in `withTenant`
 * and the site check of the hosted auth pages. Each costs a query and a cache
 * write on a miss, and the host or `?site=` value is the caller's choice.
 *
 * A legitimate client needs a handful of these per minute (the answers are
 * cached), so the budget is small. Over it, the caller gets the answer for an
 * unknown host or site, with no query.
 *
 * Fails open: an unknown client IP (one shared bucket would let one caller
 * starve everyone) or an unavailable limiter allows the lookup, like
 * `withAiIpRateLimit`. The negative cache still bounds repeats of one value.
 */
export const HOST_LOOKUP_LIMIT_PER_MINUTE = 30;
const WINDOW_S = 60;
/** Rate-limit keys put the site id in segment 2; these lookups have none yet. */
const SCOPE = '_hostlookup';

export async function allowUnauthenticatedLookup(c: Context<AppEnv>): Promise<boolean> {
  const ip = c.get('ip');
  if (!ip || ip === 'unknown') return true;
  const key = `rl:${SCOPE}:lookup:${await hashClientIdentifier(SCOPE, ip, clientHashSecret(c.env))}`;
  const verdict = await consumeRateLimit(c.get('runtime')?.rateLimiter, key, HOST_LOOKUP_LIMIT_PER_MINUTE, WINDOW_S);
  return verdict.status !== 'block';
}
