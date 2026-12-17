/**
 * Bot protection for public auth endpoints (#1261).
 *
 * A `CaptchaVerifier` checks a token a browser widget produced against the
 * provider. Business logic reaches it through `c.get('runtime').captcha` and
 * never through a Cloudflare binding, so Workers and Docker behave the same.
 *
 * The verifier only answers "what did the provider say". Whether a site uses a
 * captcha, which endpoints need one, and what to do when the provider cannot
 * answer are site decisions taken by the CMS (`services/auth/captcha-guard.ts`).
 */

/** Why a token was refused. Never depends on the account the request names. */
export type CaptchaFailureReason =
  /** The provider rejected the token, or it is malformed. */
  | 'invalid'
  /** Already used (here or at the provider) or older than the provider allows. */
  | 'expired_or_duplicate'
  /** Solved for another action (a `register` token sent to `login`). */
  | 'action_mismatch'
  /** Solved on a hostname outside the site's allowlist. */
  | 'hostname_mismatch';

/** Why the provider could not give an answer. The site's failure policy applies. */
export type CaptchaUnavailableReason =
  | 'timeout'
  | 'network'
  /** 5xx, an unreadable answer, or the provider's own `internal-error`. */
  | 'upstream'
  /** The secret is missing, not allowed, or refused by the provider. */
  | 'misconfigured';

export type CaptchaVerdict =
  | { outcome: 'pass'; action: string | null; hostname: string | null }
  | { outcome: 'fail'; reason: CaptchaFailureReason; errorCodes: string[] }
  | { outcome: 'unavailable'; reason: CaptchaUnavailableReason; errorCodes: string[] };

export interface CaptchaVerifyInput {
  /** The widget token (Turnstile: `cf-turnstile-response`). */
  token: string;
  /**
   * Name of the environment variable (Worker secret) that holds the provider
   * secret. Only `LUMIBASE_CAPTCHA_SECRET` and `LUMIBASE_CAPTCHA_SECRET_<X>`
   * are honoured, so a site setting can never send another secret out, and
   * only for a site bound to it (see `siteId`).
   */
  secretRef: string;
  /** The action the widget must have been rendered with for this endpoint. */
  expectedAction: string;
  /**
   * The trusted client IP (`extractClientIp`), passed to the provider as
   * `remoteip`. `'unknown'`, null or empty omits it.
   */
  remoteIp?: string | null;
  /** Hostnames the token may have been solved on; empty skips the check. */
  allowedHostnames?: readonly string[];
  /**
   * The site asking. A named secret is usable only by the sites the operator
   * lists in `<NAME>_SITES`; for any other site the verdict is `misconfigured`.
   */
  siteId: string;
}

export interface CaptchaVerifier {
  /** Provider id, e.g. `turnstile`. */
  readonly provider: string;
  verify(input: CaptchaVerifyInput): Promise<CaptchaVerdict>;
  /**
   * Can the provider answer right now with this secret, for this site (same
   * binding rule as `verify`)? Used when a request
   * arrives without a token: a widget cannot produce one while the provider is
   * down, and the site's failure policy then decides instead of `CAPTCHA_REQUIRED`.
   */
  probe(secretRef: string, siteId: string): Promise<'up' | 'down'>;
}

/**
 * Claim a token for single use. Resolves `true` the first time a key is seen
 * within `ttlSeconds`, `false` after. May throw when the store is down; the
 * provider's own single-use check still applies then.
 */
export type CaptchaTokenClaim = (key: string, ttlSeconds: number) => Promise<boolean>;
