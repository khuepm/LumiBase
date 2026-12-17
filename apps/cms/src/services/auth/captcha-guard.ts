/**
 * Captcha gate for the end-user auth endpoints (#1261).
 *
 * Applied, when the site's `auth.captcha` setting covers them, to
 * `POST /auth/register`, `/auth/login`, `/auth/forgot-password`,
 * `/auth/otp/request`, `/auth/magic-link/request` and
 * `/auth/resend-verification` (it sends mail too). The widget token travels
 * in the JSON body as `captchaToken`.
 *
 * Uniform answers: the gate runs before any account is looked up and reads
 * nothing but the site setting, the token and the client IP, so its answer
 * never depends on whether the email exists. Behind it each endpoint keeps its
 * own uniform answer.
 *
 * Provider outages (timeout, network, 5xx, bad secret, no verifier in the
 * runtime) follow the site's `failurePolicy`:
 *   - `fail_closed`: `503 CAPTCHA_UNAVAILABLE`.
 *   - `fail_open_with_stricter_limits` (default): the request goes on, but
 *     only within a tighter per-IP budget per endpoint (`degradedLimit`),
 *     then `429 RATE_LIMITED`. An outage never locks out every sign-in.
 * A request without a token is refused with `CAPTCHA_REQUIRED` only while the
 * provider is up: during an outage the widget cannot produce a token either.
 * The provider's health is remembered for {@link HEALTH_TTL_SECONDS}, so a
 * stream of token-less requests costs at most one probe per window.
 *
 * Staff sign-in is out of scope: a `/login` with `realm: "studio"` and no
 * token is `deferred`; the login handler refuses it later, like a wrong
 * password, if the account turns out to be an end user (no bypass by naming
 * the staff realm). Studio and the native shell never send a token and are
 * unaffected.
 */
import type { Context } from 'hono';
import type { CaptchaVerifier } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { extractClientIp } from '../../modules/login-guard/ip-extract';
import { checkAuthFlowRate, type AuthFlowRateRuntime } from '../../modules/auth/registration-guard';
import {
  DEFAULT_DEGRADED_LIMIT,
  captchaRequiredFor,
  loadCaptchaPolicy,
  type CaptchaAction,
  type CaptchaPolicy,
} from './captcha-settings';

/** How long an observed provider state (up or down) is reused. 60 s: the Workers KV minimum `expirationTtl` (a shorter TTL is refused there). */
export const HEALTH_TTL_SECONDS = 60;
const UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

export type CaptchaDecision =
  /** No captcha on this site / endpoint. */
  | { kind: 'off' }
  | { kind: 'passed' }
  /** Admitted without a verified token, within the stricter limits. */
  | { kind: 'degraded' }
  /** Staff-realm login without a token: decided once the account is known. */
  | { kind: 'deferred' }
  | {
    kind: 'refuse';
    status: 403 | 429 | 503;
    code: 'CAPTCHA_REQUIRED' | 'CAPTCHA_INVALID' | 'CAPTCHA_UNAVAILABLE' | 'RATE_LIMITED';
    message: string;
    reason?: string;
    retryAfterSeconds?: number;
  };

export interface CaptchaEvaluationInput {
  policy: CaptchaPolicy | 'unreadable';
  action: CaptchaAction;
  /** `captchaToken` from the body, unvalidated. */
  token: unknown;
  siteId: string;
  ip: string;
  verifier: CaptchaVerifier | undefined;
  runtime: AuthFlowRateRuntime | undefined;
  /** Staff-realm login: no token defers instead of refusing. */
  deferWithoutToken?: boolean;
}

/** The decision, without Hono: every input is explicit so it can be tested alone. */
export async function evaluateCaptcha(input: CaptchaEvaluationInput): Promise<CaptchaDecision> {
  const { policy } = input;
  const noToken = input.token === undefined || input.token === null || input.token === '';
  if (policy === 'unreadable') {
    // Whether the site wants a captcha is unknown. A token-less staff-realm
    // request is left alone (Studio is out of scope); everything else gets
    // the stricter default limit.
    if (noToken && input.deferWithoutToken) return { kind: 'off' };
    return degraded(input, DEFAULT_DEGRADED_LIMIT);
  }
  if (!captchaRequiredFor(policy, input.action)) return { kind: 'off' };

  const verifier = input.verifier;
  if (noToken) {
    if (input.deferWithoutToken) return { kind: 'deferred' };
    if (!verifier || (await providerHealth(input, verifier, policy)) === 'down') return outage(input, policy);
    return {
      kind: 'refuse',
      status: 403,
      code: 'CAPTCHA_REQUIRED',
      message: 'Complete the captcha challenge and try again.',
    };
  }
  if (typeof input.token !== 'string') return invalid('invalid');
  if (!verifier) return outage(input, policy);

  const verdict = await verifier.verify({
    token: input.token,
    secretRef: policy.secretRef,
    expectedAction: input.action,
    remoteIp: input.ip,
    allowedHostnames: policy.hostnames,
    siteId: input.siteId,
  });
  if (verdict.outcome === 'pass') {
    await rememberHealth(input, verifier, policy, 'up');
    return { kind: 'passed' };
  }
  if (verdict.outcome === 'fail') return invalid(verdict.reason);

  console.warn('[captcha] provider unavailable', {
    siteId: input.siteId,
    provider: verifier.provider,
    action: input.action,
    reason: verdict.reason,
  });
  await rememberHealth(input, verifier, policy, 'down');
  return outage(input, policy);
}

function invalid(reason: string): CaptchaDecision {
  return {
    kind: 'refuse',
    status: 403,
    code: 'CAPTCHA_INVALID',
    message: 'The captcha challenge failed or expired. Complete it again.',
    reason,
  };
}

async function outage(input: CaptchaEvaluationInput, policy: CaptchaPolicy): Promise<CaptchaDecision> {
  if (policy.failurePolicy === 'fail_closed') {
    return {
      kind: 'refuse',
      status: 503,
      code: 'CAPTCHA_UNAVAILABLE',
      message: 'Sign-in protection is temporarily unavailable. Try again shortly.',
      retryAfterSeconds: UNAVAILABLE_RETRY_AFTER_SECONDS,
    };
  }
  return degraded(input, policy.degradedLimit);
}

async function degraded(
  input: CaptchaEvaluationInput,
  limit: { maxPerWindow: number; windowSeconds: number },
): Promise<CaptchaDecision> {
  if (!input.runtime) return { kind: 'degraded' };
  const rate = await checkAuthFlowRate(input.runtime, `captcha-degraded:${input.action}`, input.siteId, input.ip, limit);
  if (rate.allowed) return { kind: 'degraded' };
  return {
    kind: 'refuse',
    status: 429,
    code: 'RATE_LIMITED',
    message: 'Too many requests. Please try again later.',
    retryAfterSeconds: rate.retryAfterSeconds,
  };
}

/**
 * Per site: a secret's binding is per site (`<NAME>_SITES`), so a site that
 * names a secret it is not bound to (misconfigured, an outage for it alone)
 * must not mark the provider down for the sites that may use it.
 */
function healthKey(input: CaptchaEvaluationInput, verifier: CaptchaVerifier, policy: CaptchaPolicy): string {
  return `captcha:health:${input.siteId}:${verifier.provider}:${policy.secretRef}`;
}

async function providerHealth(
  input: CaptchaEvaluationInput,
  verifier: CaptchaVerifier,
  policy: CaptchaPolicy,
): Promise<'up' | 'down'> {
  const cache = input.runtime?.cache;
  const remembered = cache ? await cache.get(healthKey(input, verifier, policy)).catch(() => null) : null;
  if (remembered === 'up' || remembered === 'down') return remembered;
  const state = await verifier.probe(policy.secretRef, input.siteId).catch(() => 'down' as const);
  await rememberHealth(input, verifier, policy, state);
  return state;
}

async function rememberHealth(
  input: CaptchaEvaluationInput,
  verifier: CaptchaVerifier,
  policy: CaptchaPolicy,
  state: 'up' | 'down',
): Promise<void> {
  const cache = input.runtime?.cache;
  if (!cache) return;
  await cache.set(healthKey(input, verifier, policy), state, { ttl: HEALTH_TTL_SECONDS }).catch(() => undefined);
}

/** `captchaToken` from a JSON body Hono has already parsed (or parses now, cached). */
async function bodyToken(c: Context<AppEnv>): Promise<unknown> {
  const body: unknown = await c.req.json().catch(() => null);
  if (!body || typeof body !== 'object') return undefined;
  return (body as { captchaToken?: unknown }).captchaToken;
}

export type CaptchaGate = { ok: true; decision: Exclude<CaptchaDecision, { kind: 'refuse' }> } | { ok: false; res: Response };

/** Run the gate for a request. A refusal comes back as the response to send. */
export async function enforceCaptcha(
  c: Context<AppEnv>,
  action: CaptchaAction,
  opts: { deferWithoutToken?: boolean } = {},
): Promise<CaptchaGate> {
  const siteId = c.get('siteId');
  if (!siteId) return { ok: true, decision: { kind: 'off' } };
  const policy = await loadCaptchaPolicy(c.get('db'), siteId);
  if (policy !== 'unreadable' && !captchaRequiredFor(policy, action)) return { ok: true, decision: { kind: 'off' } };
  const runtime = c.get('runtime') as (AuthFlowRateRuntime & { captcha?: CaptchaVerifier }) | undefined;
  const decision = await evaluateCaptcha({
    policy,
    action,
    token: await bodyToken(c),
    siteId,
    ip: extractClientIp(c),
    verifier: runtime?.captcha,
    runtime,
    deferWithoutToken: opts.deferWithoutToken,
  });
  if (decision.kind !== 'refuse') return { ok: true, decision };
  const headers: Record<string, string> = decision.retryAfterSeconds
    ? { 'retry-after': String(decision.retryAfterSeconds) }
    : {};
  const error: Record<string, unknown> = { code: decision.code, message: decision.message };
  if (decision.reason) error.reason = decision.reason;
  if (decision.retryAfterSeconds) error.retryAfterSeconds = decision.retryAfterSeconds;
  return { ok: false, res: c.json({ errors: [error] }, decision.status, headers) };
}
