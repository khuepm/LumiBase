import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env';
import { consumeRateLimit } from './rate-limit-helper';

/**
 * Per-client-IP limit for the public ActivityPub inbox (`POST /api/ap/inbox`).
 *
 * The inbox is anonymous and lives outside the `/api/v1` auth + rate-limit
 * chain; a request that passes its cheap checks makes the server fetch the
 * signer's key from a remote host. This bounds how often one client can make
 * it do that.
 *
 * Keyed by client IP only (`rl:ap-inbox:${ip}`), deliberately WITHOUT siteId:
 * an IP cycling through sites (Host headers) still shares one budget. Large
 * Fediverse servers deliver from a few egress IPs to every site, so the
 * default is generous; a sender that gets a 429 retries the delivery.
 *
 * Skipped when the client IP is unknown (no `CF-Connecting-IP` on Workers and
 * no socket peer on Node): one shared `'unknown'` bucket would let anyone lock
 * the inbox of every site. On Docker the IP is the socket peer, or the
 * forwarded client IP when that peer is in `LUMIBASE_TRUSTED_PROXIES` (B160). The inbox's own bounds (cheap checks first,
 * negative cache, per-host fetch budget) do not depend on this limiter.
 *
 * Config:
 *   - LUMIBASE_AP_INBOX_RATE_LIMIT     = req/min/IP (default 300; `0` = off)
 *   - LUMIBASE_RATE_LIMIT_FAIL_CLOSED  = `true` → 503 when the limiter is unavailable
 */

const DEFAULT_MAX = 300;
const WINDOW_S = 60;

let warnedUnknownIp = false;

function envInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function withActivityPubInboxRateLimit() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const env = c.env ?? ({} as AppEnv['Bindings']);
    const max = envInt(env.LUMIBASE_AP_INBOX_RATE_LIMIT, DEFAULT_MAX);
    if (max === 0) return next();

    const ip = c.get('ip');
    if (!ip || ip === 'unknown') {
      if (!warnedUnknownIp) {
        warnedUnknownIp = true;
        console.warn(
          '[ap-inbox-rate-limit] client IP is unknown; the ActivityPub inbox IP limit is skipped. ' +
            'Behind a reverse proxy, list it in LUMIBASE_TRUSTED_PROXIES so X-Forwarded-For is honoured.',
        );
      }
      return next();
    }

    const verdict = await consumeRateLimit(c.get('runtime')?.rateLimiter, `rl:ap-inbox:${ip}`, max, WINDOW_S);
    if (verdict.status === 'unavailable') {
      return env.LUMIBASE_RATE_LIMIT_FAIL_CLOSED === 'true'
        ? c.json({ errors: [{ code: 'RATE_LIMIT_UNAVAILABLE', message: 'Rate limiter is temporarily unavailable.' }] }, 503)
        : next();
    }
    if (verdict.status === 'block') {
      c.header('Retry-After', String(verdict.retryAfterSeconds));
      c.header('Cache-Control', 'no-store');
      return c.json({ errors: [{ code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }] }, 429);
    }
    return next();
  });
}
