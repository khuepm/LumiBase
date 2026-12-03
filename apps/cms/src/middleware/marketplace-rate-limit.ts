import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env';
import { consumeRateLimit } from './rate-limit-helper';

/**
 * Public marketplace catalog IP rate limiter (#645, epic #643 M02).
 *
 * Anonymous surface — keyed by client IP only (`rl:marketplace:${ip}`), with no
 * site or principal in the key, same shape as `withDeliverRateLimit`. Runs
 * before the handler touches the database.
 *
 * Unknown client IP (Docker without a proxy that sets `CF-Connecting-IP`):
 * every such client falls into ONE coarse bucket, `rl:marketplace:no-ip`,
 * with {@link NO_IP_MULTIPLIER}× the per-IP budget, and a warning is logged
 * once. Unlike the AI limiter this surface is anonymous, so it is not skipped
 * outright; the larger budget keeps one caller from locking out every other
 * IP-less client as quickly as a shared per-IP bucket would.
 *
 * Config:
 *   - LUMIBASE_MARKETPLACE_RATE_LIMIT  = req/min/IP (default 300; `0` = off)
 *   - LUMIBASE_RATE_LIMIT_FAIL_CLOSED  = `true` → 503 when limiter unavailable
 */

const DEFAULT_MAX = 300;
const WINDOW_S = 60;
/** Budget multiplier of the shared bucket used when the client IP is unknown. */
export const NO_IP_MULTIPLIER = 10;
export const NO_IP_BUCKET = 'rl:marketplace:no-ip';

let warnedUnknownIp = false;

function envInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function withMarketplaceCatalogRateLimit() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const env = c.env ?? ({} as AppEnv['Bindings']);
    const max = envInt(env.LUMIBASE_MARKETPLACE_RATE_LIMIT, DEFAULT_MAX);
    if (max === 0) return next();

    const failClosed = env.LUMIBASE_RATE_LIMIT_FAIL_CLOSED === 'true';
    const ip = c.get('ip');
    const known = Boolean(ip) && ip !== 'unknown';
    if (!known && !warnedUnknownIp) {
      warnedUnknownIp = true;
      console.warn(
        '[marketplace-rate-limit] client IP is unknown; public catalog requests share one coarse bucket. ' +
          'Behind a reverse proxy, set CF-Connecting-IP to the real client IP.',
      );
    }
    const verdict = known
      ? await consumeRateLimit(c.get('runtime')?.rateLimiter, `rl:marketplace:${ip}`, max, WINDOW_S)
      : await consumeRateLimit(c.get('runtime')?.rateLimiter, NO_IP_BUCKET, max * NO_IP_MULTIPLIER, WINDOW_S);

    if (verdict.status === 'unavailable') {
      if (!failClosed) return next();
      c.header('Cache-Control', 'no-store');
      return c.json(
        { errors: [{ code: 'RATE_LIMIT_UNAVAILABLE', message: 'Rate limiter is temporarily unavailable.' }] },
        503,
      );
    }

    c.header('X-RateLimit-Limit', String(verdict.limit));
    c.header('X-RateLimit-Remaining', String(verdict.remaining));
    c.header('X-RateLimit-Reset', String(verdict.resetAt));

    if (verdict.status === 'block') {
      c.header('Retry-After', String(verdict.retryAfterSeconds));
      c.header('Cache-Control', 'no-store');
      return c.json({ errors: [{ code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }] }, 429);
    }

    return next();
  });
}
