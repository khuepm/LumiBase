/**
 * Bot protection for the end-user auth endpoints (#1261): the site
 * setting `auth.captcha`.
 *
 *   {
 *     "enabled": true,
 *     "provider": "turnstile",
 *     "siteKey": "0x4AAAAAAA…",                     // public, sent to the browser
 *     "secretRef": "LUMIBASE_CAPTCHA_SECRET",        // env / Worker secret NAME
 *     "endpoints": ["register", "login", "forgot_password", "otp_request", "magic_link", "resend_verification"],
 *     "hostnames": ["shop.example.com"],             // optional allowlist
 *     "failurePolicy": "fail_open_with_stricter_limits",   // or "fail_closed"
 *     "degradedLimit": { "maxPerWindow": 5, "windowSeconds": 600 }
 *   }
 *
 * Each endpoint's captcha action is the endpoint id itself. The secret is
 * never stored here: `secretRef` names the variable that holds it, and only
 * `LUMIBASE_CAPTCHA_SECRET[_SUFFIX]` names are accepted (the value is sent to
 * the provider, so no other instance secret may be referenced). A named secret
 * is usable only by the sites the operator lists in `<NAME>_SITES`.
 *
 * Staff (Studio) sign-in is out of scope; see `captcha-guard.ts`.
 *
 * Validated on write (`settings-write-guard.ts`) and again on read, where an
 * absent or invalid value reads as off.
 */
import { and, eq } from 'drizzle-orm';
import { scopeSite, settings, type Database } from '@lumibase/database';
import { CAPTCHA_SECRET_ENV_PREFIX, isCaptchaSecretBoundToSite, isCaptchaSecretRef } from '@lumibase/runtime';

export const CAPTCHA_SETTING_KEY = 'auth.captcha';

/** The protected endpoints; each id is also the captcha action the widget must use. */
export const CAPTCHA_ACTIONS = ['register', 'login', 'forgot_password', 'otp_request', 'magic_link', 'resend_verification'] as const;
export type CaptchaAction = (typeof CAPTCHA_ACTIONS)[number];

export const CAPTCHA_PROVIDERS = ['turnstile'] as const;
export type CaptchaProviderId = (typeof CAPTCHA_PROVIDERS)[number];

export const CAPTCHA_FAILURE_POLICIES = ['fail_open_with_stricter_limits', 'fail_closed'] as const;
export type CaptchaFailurePolicy = (typeof CAPTCHA_FAILURE_POLICIES)[number];

export interface CaptchaDegradedLimit {
  maxPerWindow: number;
  windowSeconds: number;
}

/** Per IP, per endpoint, per site while the provider cannot answer. */
export const DEFAULT_DEGRADED_LIMIT: CaptchaDegradedLimit = Object.freeze({ maxPerWindow: 5, windowSeconds: 600 }) as CaptchaDegradedLimit;

export interface CaptchaPolicy {
  enabled: boolean;
  provider: CaptchaProviderId;
  siteKey: string;
  secretRef: string;
  endpoints: CaptchaAction[];
  /** Lower-cased host names; empty = not checked. */
  hostnames: string[];
  failurePolicy: CaptchaFailurePolicy;
  degradedLimit: CaptchaDegradedLimit;
}

export const CAPTCHA_OFF: CaptchaPolicy = Object.freeze({
  enabled: false,
  provider: 'turnstile',
  siteKey: '',
  secretRef: CAPTCHA_SECRET_ENV_PREFIX,
  endpoints: [],
  hostnames: [],
  failurePolicy: 'fail_open_with_stricter_limits',
  degradedLimit: DEFAULT_DEGRADED_LIMIT,
}) as CaptchaPolicy;

const KNOWN_KEYS = new Set([
  'enabled', 'provider', 'siteKey', 'secretRef', 'endpoints', 'hostnames', 'failurePolicy', 'degradedLimit',
]);
const SITE_KEY = /^[A-Za-z0-9_-]{1,128}$/;
const HOSTNAME = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;
const MAX_HOSTNAMES = 20;

export type CaptchaValidation = { ok: true; policy: CaptchaPolicy } | { ok: false; problem: string };

/** The writing site and the instance env, to check the secret's site binding on write. */
export interface CaptchaSecretBinding {
  siteId: string;
  env: Record<string, unknown>;
}

/**
 * One answer for every unusable named secret (not bound to this site, no
 * `_SITES` list, or no such variable), and it never echoes the name, so a site
 * admin learns nothing about the instance's other secrets.
 */
export const CAPTCHA_SECRET_NOT_AVAILABLE = 'auth.captcha.secretRef is not available to this site. Ask the operator to bind a captcha secret to it.';

/**
 * Strict validation, used on write. With `binding`, a named secret must also be
 * bound to the writing site (`LUMIBASE_CAPTCHA_SECRET_<NAME>_SITES`); the
 * verifier checks the same binding again on every verification.
 */
export function validateCaptchaSetting(value: unknown, binding?: CaptchaSecretBinding): CaptchaValidation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, problem: 'auth.captcha must be an object.' };
  }
  const v = value as Record<string, unknown>;
  for (const key of Object.keys(v)) {
    if (!KNOWN_KEYS.has(key)) return { ok: false, problem: `auth.captcha: unknown field "${key}".` };
  }
  if (typeof v.enabled !== 'boolean') return { ok: false, problem: 'auth.captcha.enabled must be a boolean.' };

  const provider = v.provider ?? 'turnstile';
  if (typeof provider !== 'string' || !(CAPTCHA_PROVIDERS as readonly string[]).includes(provider)) {
    return { ok: false, problem: `auth.captcha.provider must be one of ${CAPTCHA_PROVIDERS.join(', ')}.` };
  }
  let siteKey = '';
  if (v.siteKey !== undefined) {
    if (typeof v.siteKey !== 'string' || !SITE_KEY.test(v.siteKey.trim())) {
      return { ok: false, problem: 'auth.captcha.siteKey must be the provider site key (letters, digits, - and _).' };
    }
    siteKey = v.siteKey.trim();
  }
  if (v.enabled && !siteKey) return { ok: false, problem: 'auth.captcha.siteKey is required when captcha is enabled.' };

  const secretRef = v.secretRef ?? CAPTCHA_SECRET_ENV_PREFIX;
  if (typeof secretRef !== 'string' || !isCaptchaSecretRef(secretRef)) {
    return {
      ok: false,
      problem: `auth.captcha.secretRef must name ${CAPTCHA_SECRET_ENV_PREFIX} or ${CAPTCHA_SECRET_ENV_PREFIX}_<SUFFIX> (A-Z, 0-9, _).`,
    };
  }
  if (binding && !isCaptchaSecretBoundToSite(binding.env, secretRef, binding.siteId)) {
    return { ok: false, problem: CAPTCHA_SECRET_NOT_AVAILABLE };
  }

  let endpoints: CaptchaAction[] = [...CAPTCHA_ACTIONS];
  if (v.endpoints !== undefined) {
    if (!Array.isArray(v.endpoints)) return { ok: false, problem: 'auth.captcha.endpoints must be an array.' };
    endpoints = [];
    for (const entry of v.endpoints) {
      if (typeof entry !== 'string' || !(CAPTCHA_ACTIONS as readonly string[]).includes(entry)) {
        return { ok: false, problem: `auth.captcha.endpoints: "${String(entry)}" is not one of ${CAPTCHA_ACTIONS.join(', ')}.` };
      }
      if (!endpoints.includes(entry as CaptchaAction)) endpoints.push(entry as CaptchaAction);
    }
  }

  const hostnames: string[] = [];
  if (v.hostnames !== undefined) {
    if (!Array.isArray(v.hostnames) || v.hostnames.length > MAX_HOSTNAMES) {
      return { ok: false, problem: `auth.captcha.hostnames must be an array of at most ${MAX_HOSTNAMES} host names.` };
    }
    for (const entry of v.hostnames) {
      const host = typeof entry === 'string' ? entry.trim().toLowerCase() : '';
      if (!HOSTNAME.test(host)) {
        return { ok: false, problem: `auth.captcha.hostnames: "${String(entry)}" is not a host name (no scheme, port or path).` };
      }
      if (!hostnames.includes(host)) hostnames.push(host);
    }
  }

  const failurePolicy = v.failurePolicy ?? 'fail_open_with_stricter_limits';
  if (typeof failurePolicy !== 'string' || !(CAPTCHA_FAILURE_POLICIES as readonly string[]).includes(failurePolicy)) {
    return { ok: false, problem: `auth.captcha.failurePolicy must be one of ${CAPTCHA_FAILURE_POLICIES.join(', ')}.` };
  }

  let degradedLimit = DEFAULT_DEGRADED_LIMIT;
  if (v.degradedLimit !== undefined) {
    const d = v.degradedLimit as Record<string, unknown> | null;
    const max = d?.maxPerWindow;
    const win = d?.windowSeconds;
    if (
      !d || typeof d !== 'object'
      || !Number.isInteger(max) || (max as number) < 1 || (max as number) > 100
      || !Number.isInteger(win) || (win as number) < 60 || (win as number) > 86_400
    ) {
      return {
        ok: false,
        problem: 'auth.captcha.degradedLimit needs maxPerWindow 1-100 and windowSeconds 60-86400.',
      };
    }
    degradedLimit = { maxPerWindow: max as number, windowSeconds: win as number };
  }

  return {
    ok: true,
    policy: {
      enabled: v.enabled,
      provider: provider as CaptchaProviderId,
      siteKey,
      secretRef,
      endpoints,
      hostnames,
      failurePolicy: failurePolicy as CaptchaFailurePolicy,
      degradedLimit,
    },
  };
}

/** Lenient read: absent or invalid reads as off. */
export function parseCaptchaSetting(value: unknown): CaptchaPolicy {
  if (value === undefined || value === null) return CAPTCHA_OFF;
  const result = validateCaptchaSetting(value);
  return result.ok && result.policy.enabled ? result.policy : CAPTCHA_OFF;
}

export function captchaRequiredFor(policy: CaptchaPolicy, action: CaptchaAction): boolean {
  return policy.enabled && policy.endpoints.includes(action);
}

/**
 * Load the site's policy. `'unreadable'` when the settings row cannot be read:
 * the guard then applies the stricter limits instead of opening (bots) or
 * closing (every sign-in) the door.
 */
export async function loadCaptchaPolicy(db: Database, siteId: string | undefined): Promise<CaptchaPolicy | 'unreadable'> {
  if (!siteId) return CAPTCHA_OFF;
  try {
    const [row] = await db
      .select({ value: settings.value })
      .from(settings)
      .where(and(scopeSite(settings.siteId, siteId), eq(settings.key, CAPTCHA_SETTING_KEY)))
      .limit(1);
    return parseCaptchaSetting(row?.value);
  } catch {
    return 'unreadable';
  }
}

export interface PublicCaptchaConfig {
  provider: CaptchaProviderId;
  siteKey: string;
  /** Endpoint id → the action to render the widget with. Only protected endpoints are listed. */
  actions: Partial<Record<CaptchaAction, string>>;
}

/** What a frontend needs to render the widget; never the secret or its name. */
export function publicCaptchaConfig(policy: CaptchaPolicy): PublicCaptchaConfig | null {
  if (!policy.enabled || policy.endpoints.length === 0) return null;
  const actions: Partial<Record<CaptchaAction, string>> = {};
  for (const action of CAPTCHA_ACTIONS) if (policy.endpoints.includes(action)) actions[action] = action;
  return { provider: policy.provider, siteKey: policy.siteKey, actions };
}
