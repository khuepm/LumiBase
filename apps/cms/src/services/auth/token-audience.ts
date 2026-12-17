/**
 * Custom-JWT audiences (the `aud` claim).
 *
 * LumiBase issues HS256 Custom JWTs from `POST /auth/login` for two very
 * different realms that happen to share one endpoint and one signing
 * secret:
 *
 *   - `studio`   — staff/teammates whose role grants `appAccess` (or the
 *                  bootstrap admin). These tokens are allowed to reach the
 *                  Studio management surface.
 *   - `frontend` — self-service end-users (subscribers) of the public
 *                  Next.js site. These tokens are ONLY for content APIs.
 *
 * Pinning an `aud` at sign time lets `withStudioAccess` reject a
 * `frontend` token outright — a hard wall that does not depend on the
 * (separately-enforced) `appAccess` policy bundle. Defense-in-depth: even
 * if a future role misconfiguration granted a subscriber `appAccess`,
 * their token still cannot be replayed against Studio because the
 * audience says "frontend".
 *
 * A third audience, `email-verify`, tags the short-lived stateless token
 * embedded in the registration verification email. It is deliberately
 * NOT one of the login audiences so a verification link can never be used
 * as a session token (and vice versa).
 *
 * See `docs/en/architecture/decisions/0001-user-management-realms.md`.
 */

export const TOKEN_AUDIENCE = {
  /** Staff/teammates allowed into the Studio management surface. */
  studio: 'studio',
  /** Self-service frontend end-users; content APIs only. */
  frontend: 'frontend',
  /** Single-purpose email-verification link token (not a session token). */
  emailVerify: 'email-verify',
  /** Single-purpose password-reset link token (not a session token). */
  passwordReset: 'password-reset',
  /** Single-purpose MFA step-up token after password verify (not a session). */
  mfaChallenge: 'mfa-challenge',
  /** Single-purpose teammate-invite link token: set a first password (not a session). */
  inviteAccept: 'invite-accept',
  /** Single-purpose site-join consent link for an existing account (not a session). */
  siteJoin: 'site-join',
} as const;

export type TokenAudience = (typeof TOKEN_AUDIENCE)[keyof typeof TOKEN_AUDIENCE];

/**
 * Normalize the `aud` claim (jose may surface it as a string or an array)
 * into a flat list for comparison.
 */
export function audienceValues(aud: unknown): string[] {
  if (typeof aud === 'string') return [aud];
  if (Array.isArray(aud)) return aud.filter((a): a is string => typeof a === 'string');
  return [];
}

/** True when the token carries the `frontend` (subscriber) audience. */
export function isFrontendAudience(aud: unknown): boolean {
  return audienceValues(aud).includes(TOKEN_AUDIENCE.frontend);
}

/**
 * Per-realm ACCESS-token lifetimes. The two realms have different risk and
 * UX profiles, so they do not share one TTL:
 *
 *   - `studio` (staff/CMS) — `12h`; a stolen staff token is the higher-value
 *     target, and staff re-auth within a working day is cheap.
 *   - `frontend` (subscribers) — `15m`. A resource server that verifies the
 *     token locally (JWKS) cannot see a sign-out or a revoked session until
 *     the token expires, so this is the window a sign-out takes to reach
 *     every API. Staying signed in is the refresh token's job (see
 *     {@link DEFAULT_REFRESH_TTL}), not the access token's. Up to v2.5 the
 *     default was `30d`.
 *
 * Operators override via `STUDIO_SESSION_TTL` / `FRONTEND_SESSION_TTL`.
 */
export const DEFAULT_SESSION_TTL = {
  studio: '12h',
  frontend: '15m',
} as const;

/** Bounds for `FRONTEND_SESSION_TTL`, seconds: 1 minute .. 30 days. */
export const FRONTEND_SESSION_TTL_BOUNDS = { min: 60, max: 30 * 86400 } as const;

/** Accepts `<number>` (seconds) or `<number><unit>` where unit ∈ s/m/h/d/w/y. */
const TTL_PATTERN = /^\d+(\.\d+)?\s*(s|m|h|d|w|y)?$/i;

/**
 * Why `FRONTEND_SESSION_TTL` is unusable, or `null` when it is unset or valid.
 * The Node server refuses to start on a non-null answer
 * ({@link assertSessionTtlConfig}); on Workers, which have no start-up hook,
 * {@link sessionTtlFor} falls back to the default and logs the reason.
 */
export function frontendSessionTtlError(env?: { FRONTEND_SESSION_TTL?: string }): string | null {
  const raw = env?.FRONTEND_SESSION_TTL?.trim();
  if (!raw) return null;
  const { min, max } = FRONTEND_SESSION_TTL_BOUNDS;
  if (!TTL_PATTERN.test(raw)) {
    return `FRONTEND_SESSION_TTL="${raw}" is not a duration. Use seconds (900) or a number with a unit s/m/h/d (15m, 1h); allowed range ${min}s..${max / 86400}d.`;
  }
  const seconds = ttlToSeconds(raw);
  if (seconds < min || seconds > max) {
    return `FRONTEND_SESSION_TTL="${raw}" (${seconds}s) is outside the allowed range ${min}s..${max / 86400}d (default ${DEFAULT_SESSION_TTL.frontend}).`;
  }
  return null;
}

/**
 * Start-up check for the session-lifetime settings. Throws one error naming
 * every unusable setting, so a typo fails the deploy instead of silently
 * issuing tokens with a lifetime the operator did not choose.
 */
export function assertSessionTtlConfig(env: Record<string, string | undefined>): void {
  const errors = [frontendSessionTtlError(env), refreshGraceSecondsError(env), studioRefreshGraceSecondsError(env)].filter(
    (e): e is string => e !== null,
  );
  if (errors.length > 0) {
    throw new Error(`Invalid session configuration:\n- ${errors.join('\n- ')}`);
  }
}

let warnedFrontendTtl: string | null = null;

/**
 * A validated override in the form `jose`'s `setExpirationTime` accepts:
 * TTL_PATTERN allows a bare number of seconds (`900`) and any whitespace
 * before the unit, both of which jose refuses ("Invalid time period
 * format"), so every sign-in on that setting would fail. Drop whitespace and
 * give a bare number its `s`.
 */
function joseTtl(raw: string): string {
  const compact = raw.replace(/\s+/g, '');
  return /^\d+(\.\d+)?$/.test(compact) ? `${compact}s` : compact;
}

/**
 * Resolve the access-token TTL string (for `jose`'s `setExpirationTime`) for
 * a given login audience, honouring the env overrides. On the Node server an
 * invalid `FRONTEND_SESSION_TTL` never gets this far (start-up refuses it);
 * elsewhere an absent or unusable override falls back to the realm default
 * so a typo can never break sign-in.
 */
export function sessionTtlFor(
  audience: string,
  env?: { STUDIO_SESSION_TTL?: string; FRONTEND_SESSION_TTL?: string },
): string {
  if (audience === TOKEN_AUDIENCE.frontend) {
    const raw = env?.FRONTEND_SESSION_TTL?.trim();
    if (!raw) return DEFAULT_SESSION_TTL.frontend;
    const error = frontendSessionTtlError(env);
    if (error) {
      if (warnedFrontendTtl !== raw) {
        warnedFrontendTtl = raw;
        console.error(`[auth] ${error} Using ${DEFAULT_SESSION_TTL.frontend}.`);
      }
      return DEFAULT_SESSION_TTL.frontend;
    }
    return joseTtl(raw);
  }
  const raw = env?.STUDIO_SESSION_TTL?.trim();
  if (!raw || !TTL_PATTERN.test(raw)) return DEFAULT_SESSION_TTL.studio;
  return joseTtl(raw);
}

/**
 * Refresh grace window, seconds: how long after a rotation the token it
 * replaced may be presented again by the same client and receive the same
 * successor instead of tripping reuse detection. Covers two tabs (or two
 * serverless instances) refreshing at once. `0` turns it off.
 *
 * Per realm: `FRONTEND_REFRESH_REUSE_GRACE_SECONDS` is the frontend (subscriber)
 * window, default 10 s. The staff (`studio`) realm keeps strict reuse
 * detection — `STUDIO_REFRESH_REUSE_GRACE_SECONDS`, default 0 — because a
 * stolen staff token is the higher-value target and the Studio does not
 * refresh from several tabs at once the way a subscriber site does.
 */
export const DEFAULT_REFRESH_GRACE_SECONDS = 10;
export const DEFAULT_STUDIO_REFRESH_GRACE_SECONDS = 0;
export const MAX_REFRESH_GRACE_SECONDS = 60;

type GraceEnvKey = 'FRONTEND_REFRESH_REUSE_GRACE_SECONDS' | 'STUDIO_REFRESH_REUSE_GRACE_SECONDS';
type GraceEnv = { FRONTEND_REFRESH_REUSE_GRACE_SECONDS?: string; STUDIO_REFRESH_REUSE_GRACE_SECONDS?: string };

function graceSettingError(env: GraceEnv | undefined, key: GraceEnvKey, fallback: number): string | null {
  const raw = env?.[key]?.trim();
  if (!raw) return null;
  if (!/^\d+$/.test(raw) || Number(raw) > MAX_REFRESH_GRACE_SECONDS) {
    return `${key}="${raw}" must be a whole number of seconds from 0 (off) to ${MAX_REFRESH_GRACE_SECONDS} (default ${fallback}).`;
  }
  return null;
}

const warnedGrace = new Map<GraceEnvKey, string>();

function graceSetting(env: GraceEnv | undefined, key: GraceEnvKey, fallback: number): number {
  const raw = env?.[key]?.trim();
  if (!raw) return fallback;
  const error = graceSettingError(env, key, fallback);
  if (error) {
    // Workers have no start-up hook (the Node server refuses to start), so
    // say once that the value is ignored, as for FRONTEND_SESSION_TTL.
    if (warnedGrace.get(key) !== raw) {
      warnedGrace.set(key, raw);
      console.error(`[auth] ${error} Using ${fallback}.`);
    }
    return fallback;
  }
  return Number(raw);
}

/** Why `FRONTEND_REFRESH_REUSE_GRACE_SECONDS` is unusable, or `null`. */
export function refreshGraceSecondsError(env?: GraceEnv): string | null {
  return graceSettingError(env, 'FRONTEND_REFRESH_REUSE_GRACE_SECONDS', DEFAULT_REFRESH_GRACE_SECONDS);
}

/** Why `STUDIO_REFRESH_REUSE_GRACE_SECONDS` is unusable, or `null`. */
export function studioRefreshGraceSecondsError(env?: GraceEnv): string | null {
  return graceSettingError(env, 'STUDIO_REFRESH_REUSE_GRACE_SECONDS', DEFAULT_STUDIO_REFRESH_GRACE_SECONDS);
}

/** Resolved frontend refresh grace window in seconds (an unusable value → the default). */
export function refreshGraceSeconds(env?: GraceEnv): number {
  return graceSetting(env, 'FRONTEND_REFRESH_REUSE_GRACE_SECONDS', DEFAULT_REFRESH_GRACE_SECONDS);
}

/** The grace window of each realm, for `rotateRefreshToken`'s `graceSeconds`. */
export function refreshGraceSecondsByRealm(env?: GraceEnv): { frontend: number; studio: number } {
  return {
    frontend: refreshGraceSeconds(env),
    studio: graceSetting(env, 'STUDIO_REFRESH_REUSE_GRACE_SECONDS', DEFAULT_STUDIO_REFRESH_GRACE_SECONDS),
  };
}

/**
 * Per-realm REFRESH-token lifetimes — the real "stay logged in" window.
 * Unchanged by the shorter frontend access TTL: a client renews the access
 * token silently, so users are not signed out more often. Longer than the
 * access TTL above: the access JWT is the short working
 * credential, the refresh token (rotating, revocable) silently renews it
 * up to this horizon. Overridable via `STUDIO_REFRESH_TTL` /
 * `FRONTEND_REFRESH_TTL`.
 */
export const DEFAULT_REFRESH_TTL = {
  studio: '30d',
  frontend: '90d',
} as const;

/** Resolve the refresh-token TTL string for a realm, with env override. */
export function refreshTtlFor(
  audience: string,
  env?: { STUDIO_REFRESH_TTL?: string; FRONTEND_REFRESH_TTL?: string },
): string {
  const isFrontend = audience === TOKEN_AUDIENCE.frontend;
  const fallback = isFrontend ? DEFAULT_REFRESH_TTL.frontend : DEFAULT_REFRESH_TTL.studio;
  const raw = (isFrontend ? env?.FRONTEND_REFRESH_TTL : env?.STUDIO_REFRESH_TTL)?.trim();
  if (!raw || !TTL_PATTERN.test(raw)) return fallback;
  return raw;
}

const UNIT_SECONDS: Record<string, number> = {
  s: 1,
  m: 60,
  h: 3600,
  d: 86400,
  w: 604800,
  y: 31536000,
};

/**
 * Convert a TTL string (`30d`, `12h`, or a bare number of seconds) into
 * seconds. Returns 0 for an unparseable value (callers fall back to a
 * default before calling, so this is just a guard).
 */
export function ttlToSeconds(ttl: string): number {
  const m = ttl.trim().match(/^(\d+(?:\.\d+)?)\s*(s|m|h|d|w|y)?$/i);
  if (!m || !m[1]) return 0;
  const unit = (m[2] ?? 's').toLowerCase();
  return Math.floor(parseFloat(m[1]) * (UNIT_SECONDS[unit] ?? 1));
}

/**
 * Cap an access-token TTL at the end of its session (#1250, item 25): the
 * session is the refresh token the access token was minted with, so a token
 * never stays valid after its session has expired. Returns `ttl` unchanged
 * when the session outlasts it, else the seconds left (at least 1). Separate
 * from the configured TTL, whatever its default.
 */
export function capTtlAtSessionExpiry(ttl: string, sessionExpiresAt: Date, now: number = Date.now()): string {
  const left = Math.floor((sessionExpiresAt.getTime() - now) / 1000);
  if (left >= ttlToSeconds(ttl)) return ttl;
  return `${Math.max(1, left)}s`;
}
