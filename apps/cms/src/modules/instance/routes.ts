/**
 * Instance plane — `/api/v1/instance/*` (#1108, ADR-013 §6 amendment).
 *
 * One operation: `POST /organizations` creates an organization with its first
 * site, owner membership and optional subdomain, atomically and idempotently.
 * There is no read, update or delete here, and every other method or path
 * answers the canonical 404.
 *
 * Trust boundary, in this order:
 *   1. `LUMIBASE_INSTANCE_TOKEN` unset → 404. The plane does not exist.
 *   2. Per-IP rate limit — before the credential is compared and before any
 *      database statement. A limiter that cannot answer fails closed (503).
 *   3. Bearer credential, compared in constant time → 404 when it is wrong.
 *   4. Only then the system (BYPASSRLS) connection is opened.
 *
 * Not a tenant route: no withTenant/withAuth, no site header. The credential
 * never reaches a log line, an audit row or the database; audit rows carry an
 * 8-hex-char SHA-256 prefix that identifies it.
 */
import { InstanceOrganizationProvisionSchema } from '@lumibase/contracts';
import { USAGE_KINDS } from '@lumibase/contracts/platform';
import { Hono, type Context, type MiddlewareHandler } from 'hono';
import type { AppEnv } from '../../env';
import { runDetached } from '../../lib/detached';
import { systemDbFor, withSystemDb } from '../../middleware/db';
import { consumeRateLimit } from '../../middleware/rate-limit-helper';
import { recordUsage } from '../../platform/usage';
import { putHostMapping } from '../../services/domains/host-cache';
import { freeDomainSuffix } from '../../services/domains/platform-hosts';
import { finalizeSiteProvisioning } from '../../services/site-provisioning';
import { sendTeammateInvite } from '../email/invite';
import { inviteAcceptUrl } from '../email-identity/invite-link';
import { provisionOrganization } from './provisioning';
import { authorizeInstanceRequest, type InstanceAuthorization } from './token';

type InstanceEnv = AppEnv & { Variables: AppEnv['Variables'] & { instanceCredentialFingerprint: string } };

export const instanceRouter = new Hono<InstanceEnv>();

const notFound = (c: Context<InstanceEnv>) =>
  c.json({ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] }, 404);

/** Requests per minute per IP. Deliberately low: provisioning is rare and each call is expensive. */
export const DEFAULT_INSTANCE_RATE_LIMIT = 30;
const WINDOW_S = 60;

/** `0`, negative or unparsable values fall back to the default: this limiter has no off switch. */
function rateLimitOf(value: string | undefined): number {
  const n = Number.parseInt(value ?? '', 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_INSTANCE_RATE_LIMIT;
}

/**
 * Rate-limit bucket. Per client IP when one is known. Without one (no
 * `CF-Connecting-IP`, no trusted proxy header — `extractClientIp` then
 * answers `unknown`) every caller would share one bucket, and anonymous
 * traffic could spend the operator's budget. So the unknown-IP case splits:
 * callers holding the credential share a bucket keyed on its fingerprint,
 * everyone else shares one anonymous bucket. Guessing is still capped (all
 * wrong credentials land in the anonymous bucket); it just cannot lock the
 * operator out. The comparison has already run in constant time; only the
 * response waits for the limiter.
 */
function rateLimitBucket(ip: string, authorization: InstanceAuthorization): string {
  if (ip !== 'unknown' && ip !== '') return `rl:instance:${ip}`;
  return authorization.configured && authorization.authorized
    ? `rl:instance:noip:credential:${authorization.credentialFingerprint}`
    : 'rl:instance:noip:anonymous';
}

const gate: MiddlewareHandler<InstanceEnv> = async (c, next) => {
  const authorization = await authorizeInstanceRequest(c.env, c.req.header('authorization'));
  if (!authorization.configured) return notFound(c);

  const max = rateLimitOf(c.env?.LUMIBASE_INSTANCE_RATE_LIMIT);
  const ip = c.get('ip') ?? 'unknown';
  const verdict = await consumeRateLimit(c.get('runtime')?.rateLimiter, rateLimitBucket(ip, authorization), max, WINDOW_S);
  if (verdict.status === 'unavailable') {
    return c.json({ errors: [{ code: 'RATE_LIMIT_UNAVAILABLE', message: 'Rate limiter is temporarily unavailable.' }] }, 503);
  }
  if (verdict.status === 'block') {
    c.header('Retry-After', String(verdict.retryAfterSeconds));
    return c.json({ errors: [{ code: 'RATE_LIMITED', message: 'Too many requests. Please slow down.' }] }, 429);
  }

  if (!authorization.authorized) {
    // One structured line, no database write: an unauthenticated caller must
    // not be able to turn requests into audit rows (DoD §2c). Never the header.
    console.warn(JSON.stringify({
      ts: new Date().toISOString(), level: 'warn', event: 'instance_access_denied',
      requestId: c.get('requestId'), method: c.req.method, path: c.req.path, ip,
    }));
    return notFound(c);
  }
  // Only now: a header on the denial 404 would tell a configured plane from an
  // absent one.
  c.header('Cache-Control', 'no-store');
  c.set('instanceCredentialFingerprint', authorization.credentialFingerprint);
  console.log(JSON.stringify({
    ts: new Date().toISOString(), level: 'info', event: 'instance_access',
    requestId: c.get('requestId'), method: c.req.method, path: c.req.path,
    credentialFingerprint: authorization.credentialFingerprint,
  }));
  await next();
};

instanceRouter.use('*', gate);

/** Same bounds as the other `Idempotency-Key` consumers; visible ASCII only. */
const IDEMPOTENCY_KEY = /^[\x21-\x7e]{8,128}$/;

instanceRouter.post('/organizations', withSystemDb() as unknown as MiddlewareHandler<InstanceEnv>, async (c) => {
  const idempotencyKey = c.req.header('idempotency-key');
  if (idempotencyKey === undefined || !IDEMPOTENCY_KEY.test(idempotencyKey)) {
    return c.json({ errors: [{
      code: 'IDEMPOTENCY_KEY_REQUIRED',
      message: 'Idempotency-Key header is required: 8-128 visible ASCII characters.',
    }] }, 400);
  }
  const parsed = InstanceOrganizationProvisionSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ errors: [{ code: 'VALIDATION', message: parsed.error.message, issues: parsed.error.issues }] }, 400);
  }
  const input = parsed.data;
  const ctx = c as unknown as Context<AppEnv>;
  const db = systemDbFor(ctx);

  const outcome = await provisionOrganization(db, {
    input,
    idempotencyKey,
    credentialFingerprint: c.get('instanceCredentialFingerprint'),
    freeDomainSuffix: freeDomainSuffix(c.env),
    platformHosts: c.env,
    ip: c.get('ip') ?? null,
    userAgent: c.get('userAgent') ?? null,
    requestId: c.get('requestId') ?? null,
  });
  if (!outcome.ok) return c.json({ errors: [{ code: outcome.code, message: outcome.message }] }, outcome.status);

  // Effects that leave the database, after the commit and best-effort. They
  // are idempotent, so a replay runs them again: a request that committed and
  // then lost its worker is repaired by retrying with the same key. On a
  // replay `outcome.effects` is re-derived from the current rows, so a site
  // deleted since, or a hostname now owned by another site, is not repaired.
  const { result, effects } = outcome;
  const runtime = c.get('runtime');
  // A failed effect is never silent: one structured line per failure (no
  // secret, no error message — only its class), and `meta.effects: "pending"`
  // tells the caller to retry with the same key, which repairs it.
  const effectFailed = (effect: string, err: unknown) => {
    console.warn(JSON.stringify({
      ts: new Date().toISOString(), level: 'warn', event: 'instance_provisioning_effect_failed', effect,
      requestId: c.get('requestId'), organizationId: result.organization.id, siteId: result.site.id,
      error: err instanceof Error ? err.name : typeof err,
    }));
  };
  let pending = false;
  const run = async (effect: string, fn: () => Promise<unknown>) => {
    try {
      await fn();
    } catch (err) {
      pending = true;
      effectFailed(effect, err);
    }
  };
  if (effects.site) {
    await run('site_finalize', () => finalizeSiteProvisioning(db, c.env, runtime, result.site.id));
  }
  const subdomain = result.subdomain;
  if (effects.hostMapping && subdomain && runtime?.cache) {
    const cache = runtime.cache;
    await run('host_mapping', () => putHostMapping(cache, subdomain.hostname, result.site.id));
  }
  if (outcome.created) {
    recordUsage({ kind: USAGE_KINDS.seatChange, quantity: 1, unit: 'count', siteId: null, organizationId: result.organization.id });
  }
  if (input.inviteOrigin && effects.site) {
    // `inviteAcceptUrl` answers null unless the origin is one the instance
    // already trusts AND the owner is still a pending invitation placeholder,
    // so this never mails a link for an account that already has a login.
    // Detached: it outlives the response, so a failure is logged, not flagged.
    runDetached(ctx, (async () => {
      // `db` is already the system connection, so it serves the cross-site
      // reads too.
      const accept = await inviteAcceptUrl({
        db, systemDb: db, env: c.env, requestUrl: c.req.url, origin: input.inviteOrigin,
        siteId: result.site.id, userId: result.owner.userId,
      });
      if (accept) {
        await sendTeammateInvite({
          db, siteId: result.site.id, env: c.env, email: result.owner.email,
          acceptUrl: accept.url, builtInOnly: accept.builtInOnly,
        });
      }
    })().catch((err: unknown) => effectFailed('owner_invite', err)));
  }

  if (!outcome.created) c.header('Idempotency-Replayed', 'true');
  return c.json({ data: result, ...(pending ? { meta: { effects: 'pending' as const } } : {}) }, outcome.status as 201);
});

// Creation only: nothing else exists on this plane, for any method.
instanceRouter.all('*', (c) => notFound(c));
