import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env';
import { consumeRateLimit } from './rate-limit-helper';

/**
 * IP rate limiter for the inbound deployment webhook (#867).
 *
 * `POST /api/v1/deployments/webhook/:provider[/:siteId]` is public and
 * pre-auth: every request reads the site's webhook secret from the database
 * before the signature can be checked. Without a limit, anyone can make the
 * API run one settings query per request by posting to any valid site id.
 *
 * Keyed by client IP only (`rl:deploy-webhook:${ip}`), deliberately WITHOUT
 * siteId: an IP cycling through site ids still shares one budget. It has its
 * own bucket, so webhook traffic never spends the Delivery API budget
 * (`rl:deliver:${ip}`) and vice versa. Providers send webhooks from a small set
 * of egress IPs shared by every site, so the default is generous; a provider
 * that gets a 429 retries the delivery.
 *
 * Config:
 *   - LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT = req/min/IP (default 600; `0` = off)
 *   - LUMIBASE_RATE_LIMIT_FAIL_CLOSED    = `true` → 503 when limiter unavailable
 */

const DEFAULT_MAX = 600;
const WINDOW_S = 60;

function envInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function withDeployWebhookRateLimit() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const env = c.env ?? ({} as AppEnv['Bindings']);
    const max = envInt(env.LUMIBASE_DEPLOY_WEBHOOK_RATE_LIMIT, DEFAULT_MAX);
    if (max === 0) return next();

    const failClosed = env.LUMIBASE_RATE_LIMIT_FAIL_CLOSED === 'true';
    const ip = c.get('ip') ?? 'unknown';
    const verdict = await consumeRateLimit(c.get('runtime')?.rateLimiter, `rl:deploy-webhook:${ip}`, max, WINDOW_S);

    if (verdict.status === 'unavailable') {
      return failClosed
        ? c.json(
            { errors: [{ code: 'RATE_LIMIT_UNAVAILABLE', message: 'Rate limiter is temporarily unavailable.' }] },
            503,
          )
        : next();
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
