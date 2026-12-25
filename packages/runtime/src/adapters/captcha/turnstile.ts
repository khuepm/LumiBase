/**
 * Cloudflare Turnstile verifier (#1261).
 *
 * Server-side validation over HTTPS (`siteverify`) with `fetch` and Web Crypto
 * only, so the same class runs in a Worker and on Node. It does not use a
 * Cloudflare binding: Turnstile is an HTTP API on both runtimes.
 *
 *   - Secret: resolved from an env / Worker-secret NAME
 *     (`LUMIBASE_CAPTCHA_SECRET[_X]`, see `secret.ts`) for the requesting site,
 *     which must be bound to it; never from the database.
 *   - `remoteip`: the trusted client IP the CMS resolved (including a signed
 *     forwarded IP from a trusted gateway); omitted when unknown.
 *   - Single use: the token's SHA-256 is claimed in the runtime cache for the
 *     token lifetime before siteverify is called, so a replay is refused
 *     locally. Turnstile also refuses a reused token (`timeout-or-duplicate`);
 *     the local claim is best-effort and siteverify stays authoritative.
 *   - Idempotency: each verification carries an `idempotency_key`; a network
 *     error or 5xx is retried once with the same key, which Turnstile answers
 *     with the first result instead of `timeout-or-duplicate`.
 *   - Action and hostname: the answer must name the action the endpoint
 *     expects and, when the site lists hostnames, one of them.
 */

import type {
  CaptchaTokenClaim,
  CaptchaVerdict,
  CaptchaVerifier,
  CaptchaVerifyInput,
} from '../../interfaces/captcha';
import type { CacheProvider } from '../../interfaces/cache';

export const TURNSTILE_SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';

/** Turnstile tokens are valid for 300 s and at most 2048 characters. */
const TOKEN_TTL_SECONDS = 300;
const MAX_TOKEN_LENGTH = 2048;
const DEFAULT_TIMEOUT_MS = 3_000;

export interface TurnstileVerifierOptions {
  /**
   * Resolves a secret reference to the secret for a site; see
   * `captchaSecretResolver` (a secret the site is not bound to is undefined).
   */
  resolveSecret: (ref: string, siteId: string) => string | undefined;
  /** Single-use store; see {@link cacheTokenClaim}. Omit to rely on Turnstile alone. */
  claim?: CaptchaTokenClaim;
  /** Injected for tests; defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** Per attempt. Default 3000 ms. */
  timeoutMs?: number;
}

interface SiteverifyAnswer {
  success?: unknown;
  'error-codes'?: unknown;
  action?: unknown;
  hostname?: unknown;
}

type Attempt =
  | { kind: 'answer'; body: SiteverifyAnswer }
  | { kind: 'error'; reason: 'timeout' | 'network' | 'upstream'; retry: boolean };

const SECRET_ERRORS = new Set(['missing-input-secret', 'invalid-input-secret']);

export class TurnstileCaptchaVerifier implements CaptchaVerifier {
  readonly provider = 'turnstile';
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: TurnstileVerifierOptions) {
    this.fetchImpl = options.fetch ?? ((...args: Parameters<typeof fetch>) => fetch(...args));
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async verify(input: CaptchaVerifyInput): Promise<CaptchaVerdict> {
    const token = input.token.trim();
    if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
      return { outcome: 'fail', reason: 'invalid', errorCodes: [] };
    }
    const secret = this.options.resolveSecret(input.secretRef, input.siteId);
    if (!secret) return { outcome: 'unavailable', reason: 'misconfigured', errorCodes: [] };

    if (this.options.claim) {
      try {
        const first = await this.options.claim(`captcha:used:turnstile:${await sha256Hex(token)}`, TOKEN_TTL_SECONDS);
        if (!first) return { outcome: 'fail', reason: 'expired_or_duplicate', errorCodes: ['local-duplicate'] };
      } catch {
        // Store down: Turnstile's own single-use check still applies.
      }
    }

    const form = new URLSearchParams();
    form.set('secret', secret);
    form.set('response', token);
    const ip = input.remoteIp?.trim();
    if (ip && ip !== 'unknown') form.set('remoteip', ip);
    form.set('idempotency_key', crypto.randomUUID());

    let attempt = await this.post(form);
    if (attempt.kind === 'error' && attempt.retry) attempt = await this.post(form);
    if (attempt.kind === 'error') return { outcome: 'unavailable', reason: attempt.reason, errorCodes: [] };

    const answer = attempt.body;
    const errorCodes = Array.isArray(answer['error-codes'])
      ? answer['error-codes'].filter((code): code is string => typeof code === 'string')
      : [];
    if (answer.success !== true) {
      if (errorCodes.some((code) => SECRET_ERRORS.has(code))) {
        return { outcome: 'unavailable', reason: 'misconfigured', errorCodes };
      }
      if (errorCodes.includes('internal-error')) return { outcome: 'unavailable', reason: 'upstream', errorCodes };
      if (errorCodes.includes('timeout-or-duplicate')) return { outcome: 'fail', reason: 'expired_or_duplicate', errorCodes };
      return { outcome: 'fail', reason: 'invalid', errorCodes };
    }

    const action = typeof answer.action === 'string' ? answer.action : null;
    const hostname = typeof answer.hostname === 'string' ? answer.hostname.toLowerCase() : null;
    if (action !== input.expectedAction) return { outcome: 'fail', reason: 'action_mismatch', errorCodes };
    const allowed = input.allowedHostnames ?? [];
    if (allowed.length > 0 && (!hostname || !allowed.includes(hostname))) {
      return { outcome: 'fail', reason: 'hostname_mismatch', errorCodes };
    }
    return { outcome: 'pass', action, hostname };
  }

  async probe(secretRef: string, siteId: string): Promise<'up' | 'down'> {
    const secret = this.options.resolveSecret(secretRef, siteId);
    if (!secret) return 'down';
    const form = new URLSearchParams();
    form.set('secret', secret);
    // Not a token: a healthy provider answers `invalid-input-response`.
    form.set('response', 'lumibase-health-probe');
    const attempt = await this.post(form);
    if (attempt.kind === 'error') return 'down';
    const codes = Array.isArray(attempt.body['error-codes']) ? attempt.body['error-codes'] : [];
    if (codes.some((code) => typeof code === 'string' && (SECRET_ERRORS.has(code) || code === 'internal-error'))) {
      return 'down';
    }
    return 'up';
  }

  private async post(form: URLSearchParams): Promise<Attempt> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await this.fetchImpl(TURNSTILE_SITEVERIFY_URL, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: form.toString(),
        signal: controller.signal,
      });
      if (res.status >= 500) return { kind: 'error', reason: 'upstream', retry: true };
      const body = (await res.json().catch(() => null)) as SiteverifyAnswer | null;
      if (!body || typeof body !== 'object') return { kind: 'error', reason: 'upstream', retry: false };
      return { kind: 'answer', body };
    } catch (err) {
      if (controller.signal.aborted) return { kind: 'error', reason: 'timeout', retry: false };
      void err;
      return { kind: 'error', reason: 'network', retry: true };
    } finally {
      clearTimeout(timer);
    }
  }
}

/** Single-use claim over the runtime cache (`increment` returns 1 the first time). */
export function cacheTokenClaim(cache: Pick<CacheProvider, 'increment'>): CaptchaTokenClaim {
  return async (key, ttlSeconds) => (await cache.increment(key, 1, { ttl: ttlSeconds })) === 1;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}
