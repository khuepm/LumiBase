/**
 * Second factors and passwordless sign-in for the frontend realm (#145).
 *
 * The site setting `auth.frontendMfa` decides what a `frontend`-audience
 * sign-in on this site asks for after the password:
 *
 *   {
 *     "mode": "off" | "optional" | "required" | "risk",
 *     "passkeys": true,                          // site passkeys as a factor / passwordless
 *     "emailOtp": true,                          // emailed code as a factor + passwordless code/link
 *     "origins": ["https://shop.example.com"],   // the site's frontend origins
 *     "rpId": "example.com"                      // defaults to the host of origins[0]
 *   }
 *
 *   - `off` (also: absent or malformed): today's behaviour, byte for byte.
 *   - `optional`: challenge a user who has a TOTP or a passkey for this site.
 *   - `required`: always challenge; an emailed code is always offered, so a
 *     frontend token is never issued from the password alone.
 *   - `risk`: challenge only when the anomaly detector triggers.
 *
 * Studio sign-ins never read this setting. A read failure on a frontend path
 * answers `503 AUTH_POLICY_UNAVAILABLE` (fail closed), unlike
 * `auth.registration`, because here "open" would mean "skip the second factor".
 *
 * The setting is validated when written through the settings store
 * (`settings-write-guard.ts`) and validated again on read, where anything
 * invalid reads as `off`.
 */
import { and, eq } from 'drizzle-orm';
import type { Context } from 'hono';
import { scopeSite, settings, type Database } from '@lumibase/database';
import type { AppEnv } from '../../env';
import { DEFAULT_RP_NAME, normalizeOrigin, originMatchesRpId, type WebAuthnRp } from '../../modules/mfa/webauthn-config';

export const FRONTEND_MFA_SETTING_KEY = 'auth.frontendMfa';

export const FRONTEND_MFA_MODES = ['off', 'optional', 'required', 'risk'] as const;
export type FrontendMfaMode = (typeof FRONTEND_MFA_MODES)[number];

export interface FrontendMfaPolicy {
  mode: FrontendMfaMode;
  passkeys: boolean;
  emailOtp: boolean;
  /** Passwordless email code / magic link on `/auth/*`; `optional` mode only. */
  passwordless: boolean;
  /** Normalized origins (`scheme://host[:port]`). */
  origins: string[];
  /** Explicit RP ID, lower-cased; null = host of the first origin. */
  rpId: string | null;
}

export const FRONTEND_MFA_OFF: FrontendMfaPolicy = Object.freeze({
  mode: 'off',
  passkeys: false,
  emailOtp: false,
  passwordless: false,
  origins: [],
  rpId: null,
}) as FrontendMfaPolicy;

const KNOWN_KEYS = new Set(['mode', 'passkeys', 'emailOtp', 'passwordless', 'origins', 'rpId']);
const MAX_ORIGINS = 20;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

export type FrontendMfaValidation =
  | { ok: true; policy: FrontendMfaPolicy }
  | { ok: false; problem: string };

/** Strict validation, used on write. */
export function validateFrontendMfaSetting(value: unknown): FrontendMfaValidation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, problem: 'auth.frontendMfa must be an object.' };
  }
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (!KNOWN_KEYS.has(key)) return { ok: false, problem: `auth.frontendMfa: unknown field "${key}".` };
  }
  if (typeof v.mode !== 'string' || !(FRONTEND_MFA_MODES as readonly string[]).includes(v.mode)) {
    return { ok: false, problem: `auth.frontendMfa.mode must be one of ${FRONTEND_MFA_MODES.join(', ')}.` };
  }
  for (const key of ['passkeys', 'emailOtp', 'passwordless'] as const) {
    if (v[key] !== undefined && typeof v[key] !== 'boolean') {
      return { ok: false, problem: `auth.frontendMfa.${key} must be a boolean.` };
    }
  }
  let origins: string[] = [];
  if (v.origins !== undefined) {
    if (!Array.isArray(v.origins) || v.origins.length > MAX_ORIGINS) {
      return { ok: false, problem: `auth.frontendMfa.origins must be an array of at most ${MAX_ORIGINS} origins.` };
    }
    for (const entry of v.origins) {
      const normalized = typeof entry === 'string' ? normalizeOrigin(entry) : null;
      // An origin only: no path, query or fragment (a trailing slash is fine).
      if (!normalized || normalized !== String(entry).replace(/\/+$/, '')) {
        return {
          ok: false,
          problem: `auth.frontendMfa.origins: "${String(entry)}" is not an https origin (http is allowed on loopback only).`,
        };
      }
      if (!origins.includes(normalized)) origins.push(normalized);
    }
  }
  let rpId: string | null = null;
  if (v.rpId !== undefined && v.rpId !== null) {
    if (typeof v.rpId !== 'string' || !HOSTNAME.test(v.rpId.trim().toLowerCase())) {
      return { ok: false, problem: 'auth.frontendMfa.rpId must be a host name.' };
    }
    rpId = v.rpId.trim().toLowerCase();
  }
  const effectiveRpId = rpId ?? (origins[0] ? new URL(origins[0]).hostname : null);
  if (effectiveRpId) {
    const off = origins.find((o) => !originMatchesRpId(o, effectiveRpId));
    if (off) return { ok: false, problem: `auth.frontendMfa.origins: ${off} is not on the RP ID ${effectiveRpId}.` };
  }
  const passkeys = v.passkeys === true;
  if (passkeys && origins.length === 0) {
    return { ok: false, problem: 'auth.frontendMfa.passkeys needs at least one origin.' };
  }
  const passwordless = v.passwordless === true;
  // A mailbox alone is weaker than a password plus a factor, and passwordless
  // runs no anomaly detector: it cannot coexist with `required` or `risk`.
  if (passwordless && v.mode !== 'optional') {
    return { ok: false, problem: 'auth.frontendMfa.passwordless is only allowed with mode "optional".' };
  }
  return {
    ok: true,
    policy: { mode: v.mode as FrontendMfaMode, passkeys, emailOtp: v.emailOtp === true, passwordless, origins, rpId },
  };
}

/** Lenient read: absent or invalid reads as `off`. */
export function parseFrontendMfaSetting(value: unknown): FrontendMfaPolicy {
  if (value === undefined || value === null) return FRONTEND_MFA_OFF;
  const result = validateFrontendMfaSetting(value);
  return result.ok ? result.policy : FRONTEND_MFA_OFF;
}

export class FrontendPolicyUnavailableError extends Error {
  constructor(cause: unknown) {
    super('auth.frontendMfa could not be read.');
    this.name = 'FrontendPolicyUnavailableError';
    this.cause = cause;
  }
}

/** Throws {@link FrontendPolicyUnavailableError} when the setting cannot be read. */
export async function loadFrontendMfaPolicy(db: Database, siteId: string | undefined): Promise<FrontendMfaPolicy> {
  if (!siteId) return FRONTEND_MFA_OFF;
  try {
    const [row] = await db
      .select({ value: settings.value })
      .from(settings)
      .where(and(scopeSite(settings.siteId, siteId), eq(settings.key, FRONTEND_MFA_SETTING_KEY)))
      .limit(1);
    return parseFrontendMfaSetting(row?.value);
  } catch (err) {
    throw new FrontendPolicyUnavailableError(err);
  }
}

/** `503 AUTH_POLICY_UNAVAILABLE`: the frontend path fails closed. */
export function policyUnavailable(c: Context<AppEnv>): Response {
  return c.json(
    {
      errors: [{
        code: 'AUTH_POLICY_UNAVAILABLE',
        message: 'The sign-in policy for this site could not be read. Try again shortly.',
      }],
    },
    503,
  );
}

/**
 * Load the policy for a request, or the 503 to send. Saves every caller the
 * same try/catch.
 */
export async function frontendPolicyFor(
  c: Context<AppEnv>,
  siteId: string = c.get('siteId'),
): Promise<{ ok: true; policy: FrontendMfaPolicy } | { ok: false; res: Response }> {
  try {
    return { ok: true, policy: await loadFrontendMfaPolicy(c.get('db'), siteId) };
  } catch (err) {
    if (err instanceof FrontendPolicyUnavailableError) return { ok: false, res: policyUnavailable(c) };
    throw err;
  }
}

/** The site relying party for frontend passkeys, or null when not resolvable. */
export function resolveFrontendRp(policy: FrontendMfaPolicy, rpName = DEFAULT_RP_NAME): WebAuthnRp | null {
  if (policy.origins.length === 0) return null;
  const rpId = policy.rpId ?? new URL(policy.origins[0]!).hostname;
  const origins = policy.origins.filter((o) => originMatchesRpId(o, rpId));
  if (origins.length !== policy.origins.length || origins.length === 0) return null;
  return { rpId, rpName, origins };
}

export function frontendMfaEnabled(policy: FrontendMfaPolicy): boolean {
  return policy.mode !== 'off';
}

/** Passkeys as a frontend factor and for frontend passwordless sign-in. */
export function frontendPasskeysEnabled(policy: FrontendMfaPolicy): boolean {
  return policy.mode !== 'off' && policy.passkeys;
}

/** The emailed code is offered as a second factor (always under `required`). */
export function offersEmailOtp(policy: FrontendMfaPolicy): boolean {
  return policy.mode !== 'off' && (policy.emailOtp || policy.mode === 'required');
}

/** Passwordless code / magic link on `/auth/*`: on only with `emailOtp`. */
export function passwordlessEnabled(policy: FrontendMfaPolicy): boolean {
  return policy.mode === 'optional' && policy.passwordless;
}

/** True when `url` is an absolute URL on one of the site's configured origins. */
export function isFrontendOriginUrl(policy: FrontendMfaPolicy, url: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  if (parsed.username || parsed.password) return false;
  const origin = normalizeOrigin(parsed.origin);
  return origin !== null && policy.origins.includes(origin);
}

export type FrontendFactorMethod = 'totp' | 'webauthn' | 'email_otp';

export type FrontendLoginStep =
  | { action: 'issue' }
  | { action: 'challenge'; methods: FrontendFactorMethod[] }
  /** A second factor is needed but the user has none to offer. */
  | { action: 'refuse' };

/**
 * What a frontend password sign-in does next. `sitePasskeys` counts only the
 * user's passkeys registered on this site.
 */
export function decideFrontendLogin(input: {
  policy: FrontendMfaPolicy;
  totp: boolean;
  sitePasskeys: number;
  anomalyTriggered: boolean;
}): FrontendLoginStep {
  const { policy } = input;
  if (policy.mode === 'off') return { action: 'issue' };
  const methods = frontendMethods(input);
  const enrolled = input.totp || (policy.passkeys && input.sitePasskeys > 0);
  const must =
    policy.mode === 'required'
    || (policy.mode === 'optional' && enrolled)
    || (policy.mode === 'risk' && input.anomalyTriggered);
  if (!must) return { action: 'issue' };
  return methods.length > 0 ? { action: 'challenge', methods } : { action: 'refuse' };
}

/** The factors a frontend challenge offers (the `methods` of `mfa_required`). */
export function frontendMethods(input: {
  policy: FrontendMfaPolicy;
  totp: boolean;
  sitePasskeys: number;
}): FrontendFactorMethod[] {
  const out: FrontendFactorMethod[] = [];
  if (input.policy.mode === 'off') return out;
  if (input.totp) out.push('totp');
  if (input.policy.passkeys && input.sitePasskeys > 0) out.push('webauthn');
  // The emailed code is a fallback for a user with nothing enrolled; it never
  // stands in for an enrolled TOTP or passkey.
  if (out.length === 0 && offersEmailOtp(input.policy)) out.push('email_otp');
  return out;
}
