import { createMiddleware } from 'hono/factory';
import type { AppEnv } from '../env';
import { consumeRateLimit } from './rate-limit-helper';

/**
 * IP rate limiter for the public chat-agent routes (#711).
 *
 * `POST /api/v1/chat-agent/slack/*` and `/api/v1/chat-agent/webhook/*` are
 * mounted before the auth chain: the chat tool authenticates by signing the
 * body, so every request loads the integration and decrypts its signing
 * secret before the signature can be checked. Without a limit, anyone who
 * knows a site id and an integration id can make the API do that work (and
 * write a refusal audit row) once per request. This middleware runs first and
 * answers `429` without reading anything.
 *
 * Keyed by client IP only (`rl:chat-agent:${ip}`), deliberately WITHOUT the
 * site or integration id: an IP cycling through ids shares one budget. Its own
 * bucket, so chat traffic never spends the Delivery API or deployment webhook
 * budgets. Slack posts from a shared pool of egress IPs for every workspace,
 * and retries a delivery that is not acknowledged, so the default is generous.
 *
 * The client IP is the one `withAuditContext` resolved (`c.get('ip')`); this
 * middleware never parses forwarding headers itself. When that IP is missing
 * or `'unknown'` (Docker without a resolvable peer), the limiter is SKIPPED,
 * as `ai-ip-rate-limit.ts` does: one bucket shared by every unresolved client
 * would let anyone fill it with junk and lock out every site's Slack and
 * webhook deliveries. The audit rows stay bounded without it (they are
 * aggregated per integration, `routes.ts`). Behind a reverse proxy the key is
 * the proxy's address unless the proxy is trusted, so the limit is then per
 * proxy, not per client.
 *
 * Config:
 *   - LUMIBASE_CHAT_AGENT_RATE_LIMIT  = req/min/IP (default 600; `0` = off)
 *   - LUMIBASE_RATE_LIMIT_FAIL_CLOSED = `true` → 503 when limiter unavailable
 */

export const DEFAULT_CHAT_AGENT_RATE_LIMIT = 600;
const WINDOW_S = 60;

let warnedUnknownIp = false;

function envInt(value: string | undefined, fallback: number): number {
  if (value === undefined || value === '') return fallback;
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function withChatAgentRateLimit() {
  return createMiddleware<AppEnv>(async (c, next) => {
    const env = c.env ?? ({} as AppEnv['Bindings']);
    const max = envInt(env.LUMIBASE_CHAT_AGENT_RATE_LIMIT, DEFAULT_CHAT_AGENT_RATE_LIMIT);
    if (max === 0) return next();

    const ip = c.get('ip');
    if (!ip || ip === 'unknown') {
      if (!warnedUnknownIp) {
        warnedUnknownIp = true;
        console.warn(
          '[chat-agent-rate-limit] client IP is unknown; the chat-agent IP limit is skipped. ' +
            'Behind a reverse proxy, forward the real client IP.',
        );
      }
      return next();
    }

    const failClosed = env.LUMIBASE_RATE_LIMIT_FAIL_CLOSED === 'true';
    const verdict = await consumeRateLimit(c.get('runtime')?.rateLimiter, `rl:chat-agent:${ip}`, max, WINDOW_S);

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
