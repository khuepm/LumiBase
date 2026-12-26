/**
 * Recovery rate limiter — a SHARED 3-requests / IP / hour budget across
 * the `/admin/security/recover` and `/admin/security/forgot-path`
 * endpoints (admin-setup-wizard task 10.6; Req 14.8; design §4.7, §4.8).
 *
 * Backed by {@link RateLimiterProvider} on the runtime context (Redis on
 * Docker, cache.increment / per-isolate memory on Cloudflare). Key:
 * `rl:recovery:${bucket}` — shared across both endpoints so an attacker cannot
 * double the budget by splitting across paths. The bucket is the IPv4 address,
 * or the /64 of an IPv6 address: one end site holds a whole /64, so a count per
 * /128 would bound nothing there.
 *
 * When the address cannot be resolved every client would share one bucket, and
 * three requests from anyone would shut the real admin out for an hour. Those
 * clients share {@link RECOVERY_UNRESOLVED_LIMIT} per
 * {@link RECOVERY_UNRESOLVED_WINDOW_SECONDS} instead, counted per endpoint: the
 * same order of bound over an hour, a burst only holds the next minute, and
 * requests to `/forgot-path`, which needs no secret, take nothing from the two
 * steps that do. It is still one bucket per endpoint: whoever sends one request
 * a minute to the same endpoint keeps everyone else without an address out of
 * it. Nothing tells such clients apart, so the bound and the lock-out are the
 * same number.
 *
 * The recovery mail has a bound of its own, {@link takeRecoveryMail}, which
 * does not depend on the caller's address at all.
 */

import type { RateLimiterProvider } from '@lumibase/runtime';
import { MemoryRateLimiter } from '@lumibase/runtime';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';
import { ipBucket } from '../activitypub/federation';

/** Combined requests allowed per IP per window across BOTH endpoints. */
export const RECOVERY_RATE_LIMIT = 3;

/** Window length: one hour, in seconds (Req 14.8 — "/ giờ"). */
export const RECOVERY_RATE_WINDOW_SECONDS = 60 * 60;

/** What {@link extractClientIp} answers when no address could be resolved. */
const UNRESOLVED_IP = 'unknown';

/** Requests per window from all clients whose address is unresolved, together. */
export const RECOVERY_UNRESOLVED_LIMIT = 1;
export const RECOVERY_UNRESOLVED_WINDOW_SECONDS = 60;

/**
 * Recovery mails per bootstrap admin per day, whoever asks and from wherever.
 * Every mail says the same thing (the admin path), so the admin who asked has
 * the answer after the first one; more only fill the inbox.
 */
export const RECOVERY_MAIL_LIMIT = 3;
export const RECOVERY_MAIL_WINDOW_SECONDS = 24 * 60 * 60;

/**
 * The error code the route layer puts in the 429 envelope
 * (`{ errors: [{ code: 'RATE_LIMITED' }] }`).
 */
export const RECOVERY_RATE_LIMIT_CODE = 'RATE_LIMITED' as const;

/** In-process fallback for unit tests and missing runtime.rateLimiter. */
const fallbackLimiter = new MemoryRateLimiter();

/**
 * The outcome of a rate-limit check.
 */
export interface RateLimitResult {
  allowed: boolean;
  retryAfterSeconds?: number;
  remaining: number;
}

/**
 * Check (and consume) one unit of the shared recovery budget for `ip`.
 */
export async function checkRecoveryRateLimit(
  rateLimiter: RateLimiterProvider | undefined,
  ip: string,
  step: 'recover' | 'forgot-path' | 'reset-password' = 'recover',
): Promise<RateLimitResult> {
  const limiter = rateLimiter ?? fallbackLimiter;
  const unresolved = ip === UNRESOLVED_IP;
  const limit = unresolved ? RECOVERY_UNRESOLVED_LIMIT : RECOVERY_RATE_LIMIT;
  const verdict = await consumeRateLimit(
    limiter,
    unresolved ? `rl:recovery:unresolved:${step}` : `rl:recovery:${ipBucket(ip)}`,
    limit,
    unresolved ? RECOVERY_UNRESOLVED_WINDOW_SECONDS : RECOVERY_RATE_WINDOW_SECONDS,
  );

  // A limiter that is down must not keep a locked-out admin from their backup
  // code. The mail is another matter: see takeRecoveryMail.
  if (verdict.status === 'unavailable') {
    return { allowed: true, remaining: limit - 1 };
  }

  return {
    allowed: verdict.status === 'allow',
    retryAfterSeconds: verdict.retryAfterSeconds || undefined,
    remaining: verdict.remaining,
  };
}

/**
 * Take one recovery mail from the budget of `userId`. `false` means nothing is
 * sent: the budget is used up, the limiter could not answer, or it counted in
 * the memory of one instance (`perInstance`), where every instance would hand
 * out a budget of its own. An unbounded send is the worse failure here, since
 * the caller is anonymous and the admin can still recover with a backup code.
 */
export async function takeRecoveryMail(
  rateLimiter: RateLimiterProvider | undefined,
  userId: string,
): Promise<boolean> {
  const limiter = rateLimiter ?? fallbackLimiter;
  const shared: RateLimiterProvider = {
    consume: async (key, limit, windowSeconds) => {
      const result = await limiter.consume(key, limit, windowSeconds);
      if (result.perInstance) throw new Error('The rate limiter counted in the memory of this instance.');
      return result;
    },
  };
  const verdict = await consumeRateLimit(
    shared,
    `rl:recovery:mail:${userId}`,
    RECOVERY_MAIL_LIMIT,
    RECOVERY_MAIL_WINDOW_SECONDS,
  );
  return verdict.status === 'allow';
}

export function recoveryRateLimitHeaders(
  retryAfterSeconds: number,
): { readonly 'Retry-After': string } {
  return { 'Retry-After': String(retryAfterSeconds) };
}

/** Clear fallback limiter state. Test-only. */
export function __resetRecoveryRateLimitForTests(): void {
  fallbackLimiter.clear();
}
