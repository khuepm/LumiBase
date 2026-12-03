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
 * Config:
 *   - LUMIBASE_MARKETPLACE_RATE_LIMIT  = req/min/IP (default 300; `0` = off)
 *   - LUMIBASE_RATE_LIMIT_FAIL_CLOSED  = `true` → 503 when limiter unavailable
 */

const DEFAULT_MAX = 300;
const WINDOW_S = 60;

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
    const ip = c.get('ip') ?? 'unknown';
    const verdict = await consumeRateLimit(c.get('runtime')?.rateLimiter, `rl:marketplace:${ip}`, max, WINDOW_S);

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
