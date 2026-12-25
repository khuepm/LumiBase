import { Hono } from 'hono';
import { systemDbFor } from '../middleware/db';
import { organizationRoleExpression, organizationRoleForSite } from '../services/organization-access';
import type { Context } from 'hono';
import { z } from 'zod';
import { and, eq, sql } from 'drizzle-orm';
import { roles, sites, systemState, userSiteRemovals, users, userSites } from '@lumibase/database';
import type { AppEnv } from '../env';
import { runDetached } from '../lib/detached';
import { emitAuthEvent } from '../services/auth/auth-events';
import { clientHashSecret, hashClientIdentifier } from '../services/client-ip-hash';
import { authorizeSession, checkSignUp, customClaimsFor, hasTokenHook, hookRefusalResponse } from '../services/auth/auth-hooks';
import { readPublicMetadata } from '../services/auth/user-metadata';
import { hashPassword, passwordNeedsRehash, passwordPolicyKey, targetPasswordPolicy, verifyPassword, type PasswordHashPolicy } from '../services/auth/password';
import { isSelfRegistrationEnabled } from '../services/auth/registration-settings';
import { ensureSubscriberRole } from '../services/auth/frontend-role';
import {
  TOKEN_AUDIENCE,
  capTtlAtSessionExpiry,
  sessionTtlFor,
  refreshTtlFor,
  refreshGraceSecondsByRealm,
  ttlToSeconds,
} from '../services/auth/token-audience';
import {
  issueRefreshToken,
  rotateRefreshToken,
  peekRefreshToken,
  revokeRefreshToken,
  revokeAllRefreshTokens,
  revokeAllRefreshTokensEverywhere,
  refreshCookieSettings,
  refreshCsrfOk,
  REFRESH_CSRF_HEADER,
  listUserSessions,
  revokeSessionById,
  revokeOtherSessions,
  newSessionId,
  amrHasSecondFactor,
} from '../services/auth/refresh-token';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import {
  signVerificationToken,
  verifyVerificationToken,
} from '../services/auth/email-verification';
import {
  signPasswordResetToken,
  verifyPasswordResetToken,
  isResetTokenStale,
} from '../services/auth/password-reset';
import { sendVerificationEmail } from '../modules/email/verify-email';
import {
  instanceResetUrl,
  sendInstancePasswordResetEmail,
  sendPasswordResetEmail,
} from '../modules/email/password-reset';
import { accountReach, reachesBeyondSite } from '../services/auth/account-reach';
import {
  checkAuthFlowRate,
  DEFAULT_REGISTRATION_RATE_LIMIT,
  TOKEN_CONSUME_RATE_LIMIT,
} from '../modules/auth/registration-guard';
import { consumeEmailVerification, consumeInviteAccept, consumePasswordReset } from '../services/auth/single-use-consume';
import { verifyInviteAcceptToken } from '../services/auth/invite-accept';
import { verifySiteJoinToken } from '../services/auth/site-join';
import { bumpPermissionVersion } from '../services/permission-invalidation';
import { roleBelongsToSite } from '../services/site-member-delegation';
import {
  loginGuardMiddleware,
  loadLockoutPolicyFromSettings,
} from '../modules/login-guard/middleware';
import { extractClientIp } from '../modules/login-guard/ip-extract';
import { enforceCaptcha } from '../services/auth/captcha-guard';
import { CAPTCHA_OFF, loadCaptchaPolicy, publicCaptchaConfig } from '../services/auth/captcha-settings';
import {
  createCounterStore,
} from '../modules/login-guard/counter';
import { normalizeEmail } from '../modules/login-guard/email-normalize';
import { noteRequestMembers, noteSiteMembers } from '../modules/account-filter/service';
import type { AccountFilterEnv } from '../modules/account-filter/config';
import { emailLookup, isEmailIdentityConflict } from '../modules/email-identity/service';
import { STANDARD_LOCKOUT_POLICY } from '../modules/setup/policy-codec';
import {
  recordLoginFailure,
  recordLoginSuccess,
  recordAnomalyBlock,
} from '../modules/login-guard/hooks';
import {
  runDetectors,
} from '../modules/anomaly/detector';
import { createGeoSubscore } from '../modules/anomaly/geo';
import { createTimeSubscore } from '../modules/anomaly/time';
import { createDeviceSubscore } from '../modules/anomaly/device';
import type { LoginAttemptDraft } from '../modules/anomaly/types';
import { getSecurityNotificationDispatcher, scheduleWorkersDrain } from '../modules/notifications/security-dispatcher';
import { detectNewDevice, scheduleNewDeviceNotice } from '../modules/security-history/new-device';
import type { NotificationDeps } from '../modules/login-guard/hooks';
import { AuditLogger } from '../modules/audit/logger';
import { formatSafeError } from '@lumibase/contracts/utils';
import { UserPreferencesUpdateSchema, toPublicPasswordPolicy } from '@lumibase/contracts/schemas';
import {
  NewPasswordInputSchema,
  checkNewPassword,
  loadEffectivePasswordPolicy,
  loadPasswordPolicy,
  passwordPolicyErrorBody,
} from '../services/auth/password-policy';
import { loadSecondFactors, loadStaffSecondFactors, methodsOf } from '../modules/mfa/tfa-state';
import { countSitePasskeys } from '../modules/mfa/passkey-service';
import {
  FRONTEND_MFA_OFF,
  decideFrontendLogin,
  frontendMethods,
  frontendPolicyFor,
  type FrontendMfaPolicy,
} from '../services/auth/frontend-mfa-settings';
import { signMfaChallengeToken } from '../services/auth/mfa-challenge';
import { SIGNING_KEY_INVALID, resolveSessionTokenSigner } from '../services/auth/session-token';
import { resolveTokenRealm } from '../services/auth/token-realm';
import {
  DEFAULT_IDENTITY_POOL_ID,
  accountPoolId,
  capTtl,
  isPooledAccount,
  loadPoolPolicy,
  poolClaim,
  poolColumn,
  poolSessionLimits,
  realmAllowsPool,
  resolvePoolForSite,
  resolveRealmPool,
  tokenPoolMatches,
} from '../services/auth/identity-pool';
import { AuthRealmSchema, mergeLockoutPolicy } from '@lumibase/contracts/schemas';
import { sessionDatabases } from '../services/auth/session-databases';

/**
 * True for a Postgres unique-constraint violation (SQLSTATE 23505),
 * however the driver surfaces it (postgres-js sets `.code`; some layers
 * nest it under `.cause`). Used by `/auth/register` to treat a lost
 * insert race on `users_email_lower_unique` as "email already exists".
 */
/** Realm named by a raw JSON body (#1202); undefined when absent or invalid. */
function realmFromJson(body: unknown): z.infer<typeof AuthRealmSchema> | undefined {
  const realm = (body as { realm?: unknown } | null | undefined)?.realm;
  const parsed = AuthRealmSchema.safeParse(realm);
  return parsed.success ? parsed.data : undefined;
}

function isUniqueViolation(err: unknown): boolean {
  const code = (e: unknown): string | undefined =>
    e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : undefined;
  return code(err) === '23505' || code((err as { cause?: unknown })?.cause) === '23505';
}

/**
 * Read and validate a JSON request body (#1046). A body that is not JSON, or
 * that fails `schema`, answers 400 `VALIDATION` instead of letting a
 * `SyntaxError` / `ZodError` escape to `app.onError` as a 500. Same shape as
 * the passkey routes. The messages describe only the shape of the payload,
 * never anything about an account, so they cannot be used to enumerate users.
 */
async function readJsonBody<S extends z.ZodType>(
  c: Context<AppEnv>,
  schema: S,
): Promise<{ ok: true; data: z.infer<S> } | { ok: false; res: Response }> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    return {
      ok: false,
      res: c.json({ errors: [{ code: 'VALIDATION', message: 'Body must be valid JSON.' }] }, 400),
    };
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success) {
    return {
      ok: false,
      res: c.json(
        { errors: parsed.error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) },
        400,
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

export const authRouter = new Hono<AppEnv>();

/**
 * `meRouter` — current-user surface for things that don't fit naturally
 * under `/auth/*`. Mounted at `/api/v1/me` from `index.ts` (see
 * `app.route('/api/v1', api)` and `api.route('/me', meRouter)` for the
 * mount; the `withAuth` middleware on the `api` Hono instance already
 * enforces authentication).
 *
 * Co-located here on purpose: the admin-setup-wizard task 4.4 (Req 4.7;
 * design §7.3) calls out this file as the home for the endpoint, and
 * keeping the bootstrap-admin secret-handling routes in one place makes
 * it easier to spot-check that none of them accidentally leak the
 * Admin_Path. The router is mounted at `/api/v1/me` (not under `/auth`)
 * to honour the URL contract specified in design §7.3 — the Studio
 * calls `GET /api/v1/me/admin-path` post-login to render the bookmark
 * that lets an operator return to the custom path on a fresh browser.
 */
export const meRouter = new Hono<AppEnv>();

/**
 * `GET /api/v1/me/admin-path` — return the configured Admin_Path so the
 * authenticated Studio can show a "save this bookmark" reminder.
 *
 * Design notes (admin-setup-wizard Req 4.7; design §7.3):
 *
 *   - The Admin_Path is treated as a secret. Per design §7.3 it MUST
 *     never be embedded in the Studio bundle (Vite assertion in task
 *     4.8) or in any unauthenticated response — the only legitimate
 *     way for a Studio session to learn the path is via this endpoint
 *     after the user has authenticated.
 *
 *   - Authentication is enforced upstream by the `withAuth` middleware
 *     applied to the `api` Hono instance in `index.ts`. We deliberately
 *     do not re-check `c.get('auth')` here: a missing principal would
 *     mean `withAuth` is misconfigured, which is a deployment bug, not
 *     a runtime branch we want to silently paper over by issuing a
 *     second 401.
 *
 *   - We return the path inside the project's standard `{ data: { ... } }`
 *     envelope (matching `/auth/me` and the rest of the surface) rather
 *     than a bare `{ adminPath }` so callers that already understand
 *     the envelope don't need a one-off serializer. The task brief
 *     literally says "return `{ adminPath }`" — semantically the same
 *     payload, just wrapped to stay idiomatic.
 *
 *   - When the instance is still `uninitialized` (or the row predates a
 *     migration), `system_state.admin_path` is `NULL`. That's not an
 *     "auth failed" case so we return 404 `ADMIN_PATH_UNAVAILABLE`
 *     rather than 401/500, which lets the Studio render a clearer
 *     "instance not yet bootstrapped" empty state.
 */
meRouter.get('/admin-path', async (c) => {
  const db = c.get('db');

  const rows = await db
    .select({ adminPath: systemState.adminPath })
    .from(systemState)
    .where(eq(systemState.id, 'singleton'))
    .limit(1);

  const adminPath = rows[0]?.adminPath ?? null;
  if (!adminPath) {
    return c.json(
      {
        errors: [
          {
            code: 'ADMIN_PATH_UNAVAILABLE',
            message: 'Admin path is not configured for this instance.',
          },
        ],
      },
      404,
    );
  }

  return c.json({ data: { adminPath } });
});

const changePasswordSchema = z.object({
  currentPassword: z.string().min(1),
  // Bounded string only; the configurable password policy (#733) is enforced
  // below so a failure names each rule instead of a generic Zod message.
  newPassword: NewPasswordInputSchema,
});

/**
 * `POST /api/v1/me/change-password` — authenticated self-service password
 * change. Verifies the current password, sets the new hash, revokes all
 * refresh tokens on every site, and bumps `tokenVersion` so every outstanding access JWT
 * dies immediately (CWE-613/620). The caller must sign in again.
 */
meRouter.post('/change-password', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const userId = auth.userId;
  if (!userId) {
    return c.json({ errors: [{ code: 'UNAUTHENTICATED', message: 'No active session.' }] }, 401);
  }

  const read = await readJsonBody(c, changePasswordSchema);
  if (!read.ok) return read.res;
  const input = read.data;

  const [user] = await db
    .select({ id: users.id, email: users.email, passwordHash: users.passwordHash, poolId: users.poolId })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  // Accounts without a local password (SSO / CF Access) can't change one here.
  if (!user || !user.passwordHash) {
    return c.json(
      { errors: [{ code: 'NO_PASSWORD', message: 'This account does not use a password.' }] },
      400,
    );
  }

  if (!(await verifyPassword(input.currentPassword, user.passwordHash))) {
    return c.json(
      { errors: [{ code: 'INVALID_CREDENTIALS', message: 'Current password is incorrect.' }] },
      401,
    );
  }

  const policyFailure = await checkNewPassword(c, input.newPassword, {
    userInputs: [user.email, auth.email],
    poolId: user.poolId,
  });
  if (policyFailure) return c.json(passwordPolicyErrorBody(policyFailure), 400);

  const sessionDbs = await sessionDatabases(c, user.id, siteId);
  const passwordHash = await hashPassword(input.newPassword, targetPasswordPolicy(c.env as unknown as Record<string, unknown>));
  const now = new Date();
  await db
    .update(users)
    .set({
      passwordHash,
      passwordChangedAt: now,
      // Bump the session generation: every outstanding access JWT (which
      // embeds the old tokenVersion) dies immediately (CWE-613/620).
      tokenVersion: sql`${users.tokenVersion} + 1`,
      updatedAt: now,
    })
    .where(eq(users.id, user.id));
  for (const sessions of sessionDbs) await revokeAllRefreshTokensEverywhere(sessions, user.id);
  emitAuthEvent(c, { type: 'session.revoked', userId: user.id, scope: 'all', reason: 'password_changed' });

  await new AuditLogger({ db, siteId }).write({
    event: 'password_changed',
    actorEmail: user.email,
    ip: extractClientIp(c),
    userAgent: c.req.header('user-agent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata: { userId: user.id, siteId, selfService: true },
  });

  return c.json({ data: { status: 'password_changed' } });
});

/**
 * `GET /api/v1/me/preferences` — the authenticated user's preferences blob
 * (`users.preferences`). Identity-global (not per-site): a user's keybindings,
 * language, etc. follow them across every site they belong to.
 *
 * Returns `{}` when the row is missing or has no preferences yet, so the
 * Studio can merge cleanly over its built-in defaults without special-casing
 * a 404.
 */
meRouter.get('/preferences', async (c) => {
  const db = c.get('db');
  const auth = c.get('auth');
  const userId = auth.userId;
  if (!userId) {
    return c.json(
      { errors: [{ code: 'UNAUTHENTICATED', message: 'No authenticated user.' }] },
      401,
    );
  }

  const [row] = await db
    .select({ preferences: users.preferences })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  return c.json({ data: row?.preferences ?? {} });
});

/**
 * `PATCH /api/v1/me/preferences` — shallow-merge a validated patch into the
 * existing preferences blob (sparse update, like `PATCH /site`). Top-level
 * sections the patch omits are preserved; sections it includes (e.g.
 * `keybindings`) replace their previous value wholesale — the Studio sends the
 * complete override map, so this is predictable and avoids orphaned entries.
 */
meRouter.patch('/preferences', async (c) => {
  const db = c.get('db');
  const auth = c.get('auth');
  const userId = auth.userId;
  if (!userId) {
    return c.json(
      { errors: [{ code: 'UNAUTHENTICATED', message: 'No authenticated user.' }] },
      401,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const parsed = UserPreferencesUpdateSchema.safeParse(body);
  if (!parsed.success) {
    return c.json(
      { errors: [{ code: 'VALIDATION', message: parsed.error.message, issues: parsed.error.issues }] },
      400,
    );
  }
  const patch = parsed.data;

  const [row] = await db
    .select({ preferences: users.preferences })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!row) {
    return c.json(
      { errors: [{ code: 'USER_NOT_FOUND', message: 'Current user not found.' }] },
      404,
    );
  }

  const current = (row.preferences ?? {}) as Record<string, unknown>;
  const merged = { ...current, ...patch };

  await db
    .update(users)
    .set({ preferences: merged, updatedAt: new Date() })
    .where(eq(users.id, userId));

  return c.json({ data: merged });
});

/** `GET /api/v1/me/sessions` — the caller's active sessions (live refresh tokens). */
meRouter.get('/sessions', async (c) => {
  const auth = c.get('auth');
  if (!auth.userId) {
    return c.json({ errors: [{ code: 'UNAUTHENTICATED', message: 'No active session.' }] }, 401);
  }
  const current = currentSessionId(auth);
  const sessions = await listUserSessions(c.get('db'), c.get('siteId'), auth.userId);
  const data = sessions.map((s) => ({ ...s, current: current !== null && s.sessionId === current }));
  return c.json({ data });
});

/** The `sid` (session id) of the caller's access JWT, if it carries one. */
function currentSessionId(auth: { raw?: Record<string, unknown> }): string | null {
  const sid = auth.raw?.sid;
  return typeof sid === 'string' && sid.length > 0 ? sid : null;
}

/** Audit a self-service session revocation (one, others, or all). */
async function auditSessionRevocation(
  c: Context<AppEnv>,
  event: 'session_revoked' | 'sessions_revoked',
  metadata: Record<string, unknown>,
): Promise<void> {
  const auth = c.get('auth');
  await new AuditLogger({ db: c.get('db'), siteId: c.get('siteId') }).write({
    event,
    actorEmail: auth.email ?? null,
    ip: extractClientIp(c),
    userAgent: c.req.header('user-agent') ?? null,
    requestId: c.get('requestId') ?? null,
    metadata: { userId: auth.userId, siteId: c.get('siteId'), ...metadata },
  });
  if (!auth.userId) return;
  emitAuthEvent(c, {
    type: 'session.revoked',
    userId: auth.userId,
    ...(typeof metadata.sessionId === 'string' ? { sessionId: metadata.sessionId } : {}),
    scope: event === 'session_revoked' ? 'one' : metadata.scope === 'others' ? 'others' : 'all',
    reason: 'user_request',
  });
}

/** `GET /api/v1/me/metadata` — the caller's public metadata on this site. */
meRouter.get('/metadata', async (c) => {
  const userId = c.get('auth').userId;
  if (!userId) {
    return c.json({ errors: [{ code: 'UNAUTHENTICATED', message: 'No active session.' }] }, 401);
  }
  return c.json({ data: { publicMetadata: await readPublicMetadata(c.get('db'), c.get('siteId'), userId) } });
});

/**
 * `DELETE /api/v1/me/sessions/:id` — revoke one of the caller's own
 * sessions. `:id` is the stable `sessionId` (or, for older clients, the live
 * row `id`). The revoked device's access token stops working immediately.
 */
meRouter.delete('/sessions/:id', async (c) => {
  const auth = c.get('auth');
  if (!auth.userId) {
    return c.json({ errors: [{ code: 'UNAUTHENTICATED', message: 'No active session.' }] }, 401);
  }
  const revokedSessionId = await revokeSessionById(
    c.get('db'),
    c.get('siteId'),
    auth.userId,
    c.req.param('id'),
  );
  if (!revokedSessionId) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Session not found.' }] }, 404);
  }
  const wasCurrent = revokedSessionId === currentSessionId(auth);
  if (wasCurrent) clearRefreshCookie(c);
  await auditSessionRevocation(c, 'session_revoked', {
    sessionId: revokedSessionId,
    current: wasCurrent,
  });
  return c.json({
    data: { id: c.req.param('id'), sessionId: revokedSessionId, revoked: true, current: wasCurrent },
  });
});

/**
 * `DELETE /api/v1/me/sessions` — revoke the caller's sessions.
 *
 *   - default (`?scope=all`): every session, including this one (logout
 *     everywhere); the refresh cookie is cleared.
 *   - `?scope=others`: every session EXCEPT the one making the request
 *     ("sign out other devices"). Needs an access token that carries `sid`
 *     (any login since #730); otherwise 409 `NO_CURRENT_SESSION`.
 */
meRouter.delete('/sessions', async (c) => {
  const auth = c.get('auth');
  if (!auth.userId) {
    return c.json({ errors: [{ code: 'UNAUTHENTICATED', message: 'No active session.' }] }, 401);
  }
  const scope = c.req.query('scope') ?? 'all';
  if (scope !== 'all' && scope !== 'others') {
    return c.json(
      { errors: [{ code: 'VALIDATION', message: 'scope must be "all" or "others".' }] },
      400,
    );
  }

  if (scope === 'others') {
    const current = currentSessionId(auth);
    if (!current) {
      return c.json(
        {
          errors: [
            {
              code: 'NO_CURRENT_SESSION',
              message: 'This token is not tied to a session. Sign in again, then retry.',
            },
          ],
        },
        409,
      );
    }
    const revoked = await revokeOtherSessions(c.get('db'), c.get('siteId'), auth.userId, current);
    await auditSessionRevocation(c, 'sessions_revoked', { scope: 'others', revoked });
    return c.json({ data: { status: 'other_sessions_revoked', revoked } });
  }

  await revokeAllRefreshTokens(c.get('db'), c.get('siteId'), auth.userId);
  clearRefreshCookie(c);
  await auditSessionRevocation(c, 'sessions_revoked', { scope: 'all' });
  return c.json({ data: { status: 'all_sessions_revoked' } });
});

// Helper to sign Custom JWT (HS256).
//
// The `audience` (`aud` claim) pins which realm the session token belongs
// to — `studio` for staff with Studio access, `frontend` for self-service
// subscribers. `withStudioAccess` rejects `frontend` tokens outright, so a
// subscriber token can never be replayed against the management surface
// even if a policy were misconfigured (defense-in-depth). See
// `services/auth/token-audience.ts`.
/**
 * httpOnly cookie carrying the refresh token. Scoped to the auth routes so
 * it is only ever sent to `/refresh` and `/logout`. We ALSO return the
 * token in the response body (the chosen "both" transport), so SPA/SDK
 * clients on a different origin — where the cookie may be dropped — can
 * still drive refresh explicitly.
 */
const REFRESH_COOKIE = 'lumibase_refresh';
const REFRESH_COOKIE_PATH = '/api/v1/auth';

/** Shared cookie attributes (path + cross-domain settings) for set/delete. */
function refreshCookieBase(c: Context<AppEnv>) {
  const { sameSite, secure, domain } = refreshCookieSettings(c.env);
  return {
    httpOnly: true,
    secure,
    sameSite,
    path: REFRESH_COOKIE_PATH,
    ...(domain ? { domain } : {}),
  } as const;
}

function setRefreshCookie(c: Context<AppEnv>, token: string, audience: string): void {
  setCookie(c, REFRESH_COOKIE, token, {
    ...refreshCookieBase(c),
    maxAge: ttlToSeconds(refreshTtlFor(audience, c.env)),
  });
}

/** Clear the refresh cookie using the same path/domain it was set with. */
/** Expire the refresh cookie (also used by `routes/account-deletion.ts`). */
export function clearRefreshCookie(c: Context<AppEnv>): void {
  const { path, domain } = refreshCookieBase(c);
  deleteCookie(c, REFRESH_COOKIE, { path, ...(domain ? { domain } : {}) });
}

/**
 * Refresh token from the request body (`refreshToken`) or the cookie, with
 * its source. The source drives CSRF handling: a cookie is an *ambient*
 * credential the browser attaches automatically (CSRF-reachable under
 * `SameSite=None`), whereas a body token is supplied explicitly by the
 * caller and cannot be sent by a cross-site simple request.
 */
function readRefreshToken(
  c: Context<AppEnv>,
  body?: { refreshToken?: unknown },
): { token: string; source: 'body' | 'cookie' | 'none' } {
  const fromBody = typeof body?.refreshToken === 'string' ? body.refreshToken.trim() : '';
  if (fromBody) return { token: fromBody, source: 'body' };
  const fromCookie = getCookie(c, REFRESH_COOKIE) || '';
  if (fromCookie) return { token: fromCookie, source: 'cookie' };
  return { token: '', source: 'none' };
}

/** True when the request satisfies the cookie-path CSRF requirement. */
function cookieCsrfOk(c: Context<AppEnv>, source: 'body' | 'cookie' | 'none'): boolean {
  return refreshCsrfOk(source, c.req.header(REFRESH_CSRF_HEADER));
}

const registerSchema = z.object({
  email: z.string().email(),
  // Bounded here; the configurable password policy (#733) is enforced in the
  // handler so the 400 names each failed rule (CWE-521).
  password: NewPasswordInputSchema,
  firstName: z.string().optional(),
  lastName: z.string().optional(),
  // Identity pools (#1202): accepted for symmetry with the other public auth
  // bodies but never read — self-registration always creates an end user
  // (the site's pool on a pooled site, the default pool elsewhere).
  realm: AuthRealmSchema.optional(),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
  realm: AuthRealmSchema.optional(),
});

const forgotPasswordSchema = z.object({
  email: z.string().email(),
  realm: AuthRealmSchema.optional(),
});

const resendVerificationSchema = z.object({
  email: z.string().email(),
  realm: AuthRealmSchema.optional(),
});

const resetPasswordSchema = z.object({
  token: z.string().min(1),
  // Bounded here; the same password policy as every other path (#733) is
  // enforced in the handler once the token is known to be valid (CWE-521).
  password: NewPasswordInputSchema,
  realm: AuthRealmSchema.optional(),
});

/** The `429` every public auth-flow brake answers with. */
function rateLimitedResponse(c: Context<AppEnv>, retryAfterSeconds: number, message: string) {
  return c.json(
    { errors: [{ code: 'RATE_LIMITED', message, retryAfterSeconds }] },
    429,
    { 'retry-after': String(retryAfterSeconds) },
  );
}

/**
 * Public self-service registration for FRONTEND end-users (the people who
 * sign up on the consumer Next.js site to read content). This is a
 * separate realm from staff onboarding: staff are created invite-only via
 * `POST /api/v1/users/invite` (admin-gated, `member`/`administrator`
 * roles with Studio access). This endpoint is intentionally
 * unauthenticated and is bypassed by `withAuth` / `withStudioAccess` like
 * `/login`.
 *
 * Guardrails (see ADR-011 — user-management realms):
 *   1. Least-privilege role is resolved SERVER-SIDE
 *      ({@link ensureSubscriberRole}) — the request body can never choose
 *      a role, so a self-registered visitor can never get Studio/admin.
 *   2. The account starts `status: 'invited'` (inactive) and must verify
 *      its email before `/login` will issue a token (login already gates
 *      on `status === 'active'`).
 *   3. Per-IP rate limit brakes scripted mass-registration.
 *   4. Anti-enumeration: the response is an identical generic 202 whether
 *      or not the email already exists. We only create + email on a new,
 *      valid email.
 */
authRouter.post('/register', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  // Self-registration switch (#994). A site that has no public audience can
  // close the subscriber sign-up surface entirely instead of relying on rate
  // limits and email verification. Checked before anything else, so a closed
  // site does no hashing and creates nothing.
  if (!(await isSelfRegistrationEnabled(db, siteId))) {
    return c.json(
      { errors: [{ code: 'REGISTRATION_DISABLED', message: 'Self-registration is not available on this site.' }] },
      403,
    );
  }

  // (3) Best-effort per-IP abuse brake. Runs before body parse / hashing
  // so a flood is cheap to reject.
  const rate = await checkAuthFlowRate(
    c.get('runtime'),
    'reg-rate',
    siteId,
    ip,
    DEFAULT_REGISTRATION_RATE_LIMIT,
  );
  if (!rate.allowed) {
    return c.json(
      {
        errors: [
          {
            code: 'RATE_LIMITED',
            message: 'Too many registration attempts. Please try again later.',
            retryAfterSeconds: rate.retryAfterSeconds,
          },
        ],
      },
      429,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const parsedInput = registerSchema.safeParse(body);
  if (!parsedInput.success) {
    return c.json(
      {
        errors: [
          {
            code: 'VALIDATION',
            message: parsedInput.error.message,
            issues: parsedInput.error.issues,
          },
        ],
      },
      400,
    );
  }
  const input = parsedInput.data;
  // Bot protection (#1261), when the site turned it on. Before the
  // password policy, the sign-up hooks and the account lookup, so the answer
  // never depends on whether the address is taken.
  const captcha = await enforceCaptcha(c, 'register');
  if (!captcha.ok) return captcha.res;
  // Password policy (#733). Evaluated before the account lookup and
  // independent of it, so the response cannot reveal whether the e-mail
  // exists (anti-enumeration below still holds).
  // Identity pool of the new account (#1202), resolved before anything else
  // reads an account. Public self-registration only ever creates an end user:
  // on a site with its own pool it always lands in that pool, whatever realm
  // the caller names (`realm: 'studio'` must never mint a default-pool, i.e.
  // staff-pool, account there), as social sign-up does. On a site without a
  // pool the realm was always ignored and still is.
  const pool = await resolveRealmPool(db, siteId, 'frontend');
  const policyFailure = await checkNewPassword(c, input.password, {
    userInputs: [input.email, input.firstName, input.lastName],
    poolId: pool.poolId,
  });
  if (policyFailure) return c.json(passwordPolicyErrorBody(policyFailure), 400);
  // Before the account lookup, for the same reason: the answer depends on what
  // was typed, never on whether the address is taken.
  const refusedSignUp = await checkSignUp(c, {
    email: input.email,
    firstName: input.firstName ?? null,
    lastName: input.lastName ?? null,
    method: 'password',
  });
  if (refusedSignUp) return hookRefusalResponse(c, refusedSignUp, 'SIGN_UP_DENIED');
  const emailLower = normalizeEmail(input.email);
  // #794: resolve the account under the instance email identity mode
  // (`root` mode matches any +tag / Gmail-dot alias of the stored address),
  // in the request's identity pool (#1202).
  const emailMatch = (await emailLookup(db, emailLower, pool.poolId)).where;

  const audit = new AuditLogger({ db, siteId });

  // (4) Anti-enumeration: look the user up but DON'T branch the response on
  // it. Only a brand-new email triggers the create + verification email;
  // an existing email silently falls through to the same generic 202.
  const [existing] = await db
    .select({ id: users.id })
    .from(users)
    .where(emailMatch)
    .limit(1);

  if (!existing) {
    const passwordHash = await hashPassword(input.password, targetPasswordPolicy(c.env as unknown as Record<string, unknown>));
    // (1) Server-resolved least-privilege role. Never from the body.
    const subscriberRoleId = await ensureSubscriberRole(db, siteId);

    // The SELECT above is advisory; the unique indexes are the real guard:
    // `users_email_lower_unique` / `users_email_canonical_unique` for the
    // account (a concurrent registration, or an alias of an existing account
    // under `root` mode — #794) and `user_sites_site_identity_unique` for the
    // membership (an alias of an existing member on a `strict` site). The
    // account and its membership commit together, so a refused membership
    // never leaves an orphan account; every such conflict falls through to
    // the identical generic 202 (H3 + anti-enum).
    let newUser: { id: string; email: string } | undefined;
    try {
      newUser = await db.transaction(async (tx) => {
        const [created] = await tx
          .insert(users)
          .values({
            email: input.email,
            passwordHash,
            firstName: input.firstName,
            lastName: input.lastName,
            // (2) Inactive until email verification flips it to 'active'.
            status: 'invited',
            ...poolColumn(pool.poolId),
          })
          .returning({ id: users.id, email: users.email });
        if (created) {
          await tx
            .insert(userSites)
            .values({ userId: created.id, siteId, roleId: subscriberRoleId })
            .onConflictDoNothing({ target: [userSites.userId, userSites.siteId] });
        }
        return created;
      });
    } catch (err) {
      if (!isUniqueViolation(err) && !isEmailIdentityConflict(err)) throw err;
      newUser = undefined;
    }

    if (newUser) {
      await noteRequestMembers(c, [newUser.id]);
      // Stateless verification token (no DB row); emailed inside the link.
      const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
      if (jwtSecret) {
        const token = await signVerificationToken(
          { userId: newUser.id, siteId, ...poolClaim(pool.poolId) },
          jwtSecret,
        );
        // Best-effort, fire-and-forget AFTER the row is committed so a mail
        // failure can't roll the registration back.
        const sendMail = sendVerificationEmail({
          db,
          domainsDb: systemDbFor(c),
          siteId,
          env: c.env,
          email: input.email,
          token,
        });
        runDetached(c, sendMail);
      }

      await audit.write({
        event: 'user_registered',
        actorEmail: input.email,
        ip,
        userAgent,
        requestId: c.get('requestId') ?? null,
        metadata: {
          userId: newUser.id,
          siteId,
          roleId: subscriberRoleId,
          selfService: true,
        },
      });
      emitAuthEvent(c, { type: 'user.created', userId: newUser.id, method: 'password' });
    }
  }

  return c.json(
    {
      data: {
        status: 'pending_verification',
        message:
          'If this email is eligible, a verification link has been sent. ' +
          'Confirm it to activate your account.',
      },
    },
    202,
  );
});

/**
 * Public email-verification endpoint. Completes self-service
 * registration by flipping the user from `invited` → `active`.
 *
 * The token is a stateless HS256 JWT minted at registration
 * ({@link signVerificationToken}); single-use is enforced by the state
 * transition (an already-`active` account returns `already_verified`).
 * Bypassed by `withAuth` / `withStudioAccess` like `/login` + `/register`.
 */
authRouter.post('/verify-email', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  // Per-IP brake before any JWT work (#732): the other public auth routes
  // had one, this one did not.
  const rate = await checkAuthFlowRate(c.get('runtime'), 'verify-rate', siteId, ip, TOKEN_CONSUME_RATE_LIMIT);
  if (!rate.allowed) {
    return rateLimitedResponse(c, rate.retryAfterSeconds, 'Too many requests. Please try again later.');
  }

  const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
  if (!jwtSecret) {
    return c.json(
      { errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] },
      500,
    );
  }

  const body = await c.req.json<Record<string, unknown>>().catch(() => ({}) as Record<string, unknown>);
  const token =
    typeof body?.token === 'string' && body.token.length > 0
      ? body.token
      : c.req.query('token') ?? '';

  const claims = token ? await verifyVerificationToken(token, jwtSecret) : null;
  // The token is bound to the site it was issued for; reject expired,
  // tampered, wrong-audience, or cross-tenant tokens with one generic code.
  if (!claims || claims.siteId !== siteId) {
    return c.json(
      { errors: [{ code: 'INVALID_TOKEN', message: 'Verification link is invalid or has expired.' }] },
      400,
    );
  }

  const [user] = await db
    .select({ id: users.id, status: users.status, email: users.email, isBootstrap: users.isBootstrap, poolId: users.poolId })
    .from(users)
    .where(eq(users.id, claims.userId))
    .limit(1);

  // The account must still have access to the site the link was issued for,
  // and be in the identity pool the link was issued for (#1202).
  if (
    !user
    || !tokenPoolMatches(claims.poolId, user)
    || !(await realmAllowsPool(db, siteId, realmFromJson(body), accountPoolId(user)))
    || (await accountReach(systemDbFor(c), user, siteId)) === 'none'
  ) {
    return c.json(
      { errors: [{ code: 'INVALID_TOKEN', message: 'Verification link is invalid or has expired.' }] },
      400,
    );
  }

  if (user.status === 'active') {
    return c.json({ data: { status: 'already_verified' } });
  }
  if (user.status === 'suspended' || user.status === 'deleted') {
    return c.json(
      { errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] },
      403,
    );
  }

  // Single winner (#732): the `invited → active` flip is one conditional
  // UPDATE, so of N concurrent requests with this link exactly one verifies
  // and audits; the rest see the account already active.
  const consumed = await consumeEmailVerification(db, user.id);
  if (consumed === 'already_verified') {
    return c.json({ data: { status: 'already_verified' } });
  }
  if (consumed === 'disabled') {
    return c.json(
      { errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] },
      403,
    );
  }
  if (consumed === 'not_found') {
    return c.json(
      { errors: [{ code: 'INVALID_TOKEN', message: 'Verification link is invalid or has expired.' }] },
      400,
    );
  }

  await new AuditLogger({ db, siteId }).write({
    event: 'email_verified',
    actorEmail: user.email,
    ip,
    userAgent,
    requestId: c.get('requestId') ?? null,
    metadata: { userId: user.id, siteId, selfService: true },
  });
  emitAuthEvent(c, { type: 'user.verified', userId: user.id });

  return c.json({ data: { status: 'verified' } });
});

/**
 * Public "resend verification" endpoint — re-issues the activation email
 * when the original was lost. Same guardrails as forgot-password:
 * per-IP rate-limited and a generic `202` regardless of outcome (no
 * enumeration). Only an existing, NOT-yet-active, password-based account
 * (i.e. a self-service registrant still at `invited`) is re-emailed; an
 * already-active or non-password (SSO/staff-invite) account silently falls
 * through. Bypassed by `withAuth` / `withStudioAccess` like the other
 * public auth routes.
 */
authRouter.post('/resend-verification', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  const rate = await checkAuthFlowRate(
    c.get('runtime'),
    'resend-rate',
    siteId,
    ip,
    DEFAULT_REGISTRATION_RATE_LIMIT,
  );
  if (!rate.allowed) {
    return c.json(
      {
        errors: [
          {
            code: 'RATE_LIMITED',
            message: 'Too many requests. Please try again later.',
            retryAfterSeconds: rate.retryAfterSeconds,
          },
        ],
      },
      429,
    );
  }

  const read = await readJsonBody(c, resendVerificationSchema);
  if (!read.ok) return read.res;
  const input = read.data;
  // Bot protection (#1261): it sends mail, so a bot that registered an
  // address once must not resend to it from rotating IPs. Before the account
  // lookup, so the answer stays the same for every address.
  const captcha = await enforceCaptcha(c, 'resend_verification');
  if (!captcha.ok) return captcha.res;
  const emailLower = normalizeEmail(input.email);
  // #794: resolve the account under the instance email identity mode
  // (`root` mode matches any +tag / Gmail-dot alias of the stored address),
  // in the identity pool of the requested realm (#1202).
  const pool = await resolveRealmPool(db, siteId, input.realm);
  const emailMatch = (await emailLookup(db, emailLower, pool.poolId)).where;

  const [user] = await db
    .select({
      id: users.id,
      status: users.status,
      passwordHash: users.passwordHash,
      email: users.email,
      isBootstrap: users.isBootstrap,
      poolId: users.poolId,
    })
    .from(users)
    .where(emailMatch)
    .limit(1);

  // Only an account of THIS site: the link is built from the site's own URL and
  // template. Resolved for unknown addresses too, so the query cost is the same.
  const reach = await accountReach(systemDbFor(c), user, siteId);

  // Eligible = exists, not yet activated, and password-based (a self-service
  // registrant). Active accounts have nothing to verify; passwordless
  // accounts (SSO / staff invite) use a different onboarding path; suspended
  // and deleted (#1049) accounts are not mailed a link at all.
  if (user && reach !== 'none' && user.status === 'invited' && user.passwordHash) {
    const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
    if (jwtSecret) {
      const token = await signVerificationToken({ userId: user.id, siteId, ...poolClaim(pool.poolId) }, jwtSecret);
      const sendMail = sendVerificationEmail({
        db,
        domainsDb: systemDbFor(c),
        siteId,
        env: c.env,
        email: user.email,
        token,
      });
      runDetached(c, sendMail);
      await new AuditLogger({ db, siteId }).write({
        event: 'verification_resent',
        actorEmail: user.email,
        ip,
        userAgent,
        requestId: c.get('requestId') ?? null,
        metadata: { userId: user.id, siteId },
      });
    }
  }

  return c.json(
    {
      data: {
        status: 'verification_resent',
        message: 'If this email needs verification, a new link has been sent.',
      },
    },
    202,
  );
});

/**
 * `GET /api/v1/auth/password-policy` — the public password rule set (#733).
 *
 * Unauthenticated on purpose: the reset-password, registration and invite
 * pages need it before the user has a session, to render the live checklist
 * and strength meter. It exposes only what a user needs to pick a compliant
 * password (lengths, required classes, minimum strength, whether a breach
 * check runs) — nothing secret. Cache briefly so a page load doesn't hit the
 * settings table every keystroke-driven re-render.
 */
authRouter.get('/password-policy', async (c) => {
  // On a site with its own identity pool (#1202) the frontend realm's rules
  // include the pool's (stricter) overrides; `?realm=studio` reads the staff
  // rules. A site without a pool answers exactly as before.
  // The pool is resolved on the request db, as login and registration resolve
  // it (B253, #1110); the rules themselves are instance settings, read on the
  // default database exactly as `checkNewPassword` reads them when enforcing.
  const realmParam = AuthRealmSchema.safeParse(c.req.query('realm'));
  const pool = await resolveRealmPool(c.get('db'), c.get('siteId'), realmParam.success ? realmParam.data : undefined);
  const policy = pool.pooled
    ? await loadEffectivePasswordPolicy(systemDbFor(c), pool.poolId)
    : await loadPasswordPolicy(systemDbFor(c));
  // Bot protection (#1261): what a sign-up / sign-in page needs to
  // render the widget (provider, public site key, action per protected
  // endpoint), or null. Never the secret or its name. Staff sign-in is out of
  // scope, so `?realm=studio` always reads null.
  const realm = realmParam.success ? realmParam.data : undefined;
  const captchaPolicy = realm === 'studio' ? CAPTCHA_OFF : await loadCaptchaPolicy(c.get('db'), c.get('siteId'));
  const captcha = captchaPolicy === 'unreadable' ? null : publicCaptchaConfig(captchaPolicy);
  // The answer varies by site (resolved from `X-Lumi-Site` or the host) and by
  // `?realm` (#1202). Shared caches must not serve one site's rules for
  // another's: `private` keeps it to the browser, and `Vary` keys the browser
  // copy on the site header (the host and the query are already in the URL).
  c.header('cache-control', 'private, max-age=60');
  c.header('vary', 'X-Lumi-Site');
  return c.json({ data: { ...toPublicPasswordPolicy(policy), captcha } });
});

/**
 * Public "forgot password" endpoint for self-service end-users.
 *
 * Anti-enumeration: always returns the same generic `202` regardless of
 * whether the email exists or is eligible. Only an existing, active,
 * password-based account with access to this site (same rules as `/login`)
 * gets a reset email. An account that reaches beyond the site gets an
 * instance-controlled link instead of the site's. Per-IP rate-limited.
 * Bypassed by `withAuth` / `withStudioAccess` like the other public auth
 * routes.
 */
authRouter.post('/forgot-password', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  const rate = await checkAuthFlowRate(
    c.get('runtime'),
    'forgot-rate',
    siteId,
    ip,
    DEFAULT_REGISTRATION_RATE_LIMIT,
  );
  if (!rate.allowed) {
    return c.json(
      {
        errors: [
          {
            code: 'RATE_LIMITED',
            message: 'Too many requests. Please try again later.',
            retryAfterSeconds: rate.retryAfterSeconds,
          },
        ],
      },
      429,
    );
  }

  const read = await readJsonBody(c, forgotPasswordSchema);
  if (!read.ok) return read.res;
  const input = read.data;
  // Bot protection (#1261): before the account lookup, so the answer
  // stays the same for every address. Whatever the realm: Studio never calls
  // this endpoint, and on a site without its own pool the staff realm reaches
  // the same accounts.
  const captcha = await enforceCaptcha(c, 'forgot_password');
  if (!captcha.ok) return captcha.res;
  const emailLower = normalizeEmail(input.email);
  // Identity pool of the requested realm (#1202).
  const pool = await resolveRealmPool(db, siteId, input.realm);
  // #794: resolve the account under the instance email identity mode
  // (`root` mode matches any +tag / Gmail-dot alias of the stored address).
  const emailMatch = (await emailLookup(db, emailLower, pool.poolId)).where;

  const [user] = await db
    .select({
      id: users.id,
      status: users.status,
      passwordHash: users.passwordHash,
      email: users.email,
      isBootstrap: users.isBootstrap,
      poolId: users.poolId,
    })
    .from(users)
    .where(emailMatch)
    .limit(1);

  // The password opens every site the account belongs to, so how far it reaches
  // decides whether this site may issue a link and who carries it. Resolved for
  // unknown addresses too, so the query cost is the same.
  const reach = await accountReach(systemDbFor(c), user, siteId);

  // Only mint + email for an eligible account. A non-existent, inactive,
  // passwordless (SSO/CF Access) or other-site account silently falls through to
  // the same generic response — no enumeration, no reset for accounts that
  // don't use password auth.
  if (user && reach !== 'none' && user.status === 'active' && user.passwordHash) {
    const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
    if (jwtSecret) {
      const token = await signPasswordResetToken(
        { userId: user.id, siteId, delivery: reach, ...poolClaim(accountPoolId(user)) },
        jwtSecret,
      );
      if (reach === 'site') {
        runDetached(c, sendPasswordResetEmail({ db, domainsDb: systemDbFor(c), siteId, env: c.env, email: user.email, token }));
      } else {
        const resetUrl = instanceResetUrl(c.env, { token, siteId });
        if (resetUrl) {
          runDetached(c, sendInstancePasswordResetEmail({ env: c.env, email: user.email, resetUrl }));
        } else {
          // Fail closed: never fall back to the site's URL for this account.
          console.warn('[auth] password reset not sent: set LUMIBASE_STUDIO_URL to reset multi-site accounts', {
            requestId: c.get('requestId') ?? null,
            userId: user.id,
          });
        }
      }
      await new AuditLogger({ db, siteId }).write({
        event: 'password_reset_requested',
        actorEmail: user.email,
        ip,
        userAgent,
        requestId: c.get('requestId') ?? null,
        metadata: { userId: user.id, siteId, delivery: reach },
      });
    }
  }

  return c.json(
    {
      data: {
        status: 'reset_requested',
        message: 'If an account exists for this email, a reset link has been sent.',
      },
    },
    202,
  );
});

/**
 * Public "reset password" endpoint. Consumes a stateless `password-reset`
 * token ({@link signPasswordResetToken}) and sets the new password hash.
 * Bypassed by `withAuth` / `withStudioAccess` like the other public auth
 * routes.
 */
authRouter.post('/reset-password', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  // Per-IP brake before body parse, JWT work or PBKDF2 (#732).
  const rate = await checkAuthFlowRate(c.get('runtime'), 'reset-rate', siteId, ip, TOKEN_CONSUME_RATE_LIMIT);
  if (!rate.allowed) {
    return rateLimitedResponse(c, rate.retryAfterSeconds, 'Too many requests. Please try again later.');
  }

  const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
  if (!jwtSecret) {
    return c.json(
      { errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] },
      500,
    );
  }

  const read = await readJsonBody(c, resetPasswordSchema);
  if (!read.ok) return read.res;
  const input = read.data;

  const claims = await verifyPasswordResetToken(input.token, jwtSecret);
  // Reject expired / tampered / wrong-audience / cross-tenant tokens with
  // one generic code.
  if (!claims || claims.siteId !== siteId) {
    return c.json(
      { errors: [{ code: 'INVALID_TOKEN', message: 'Reset link is invalid or has expired.' }] },
      400,
    );
  }

  const [user] = await db
    .select({
      id: users.id,
      status: users.status,
      email: users.email,
      passwordChangedAt: users.passwordChangedAt,
      tokenVersion: users.tokenVersion,
      isBootstrap: users.isBootstrap,
      poolId: users.poolId,
    })
    .from(users)
    .where(eq(users.id, claims.userId))
    .limit(1);

  // Access is checked again: the account may have left the site, or come to
  // reach beyond it, since a link was sent through the site's own channel.
  const reach = await accountReach(systemDbFor(c), user, siteId);
  if (
    !user
    || reach === 'none'
    || (reach === 'instance' && claims.delivery === 'site')
    // Bound to the identity pool it was issued for (#1202).
    || !tokenPoolMatches(claims.poolId, user)
    || !(await realmAllowsPool(db, siteId, input.realm, accountPoolId(user)))
  ) {
    return c.json(
      { errors: [{ code: 'INVALID_TOKEN', message: 'Reset link is invalid or has expired.' }] },
      400,
    );
  }
  if (user.status === 'suspended' || user.status === 'deleted') {
    return c.json(
      { errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] },
      403,
    );
  }

  // Single-use enforcement (H1) — see `isResetTokenStale`.
  if (isResetTokenStale(claims.issuedAt, user.passwordChangedAt)) {
    return c.json(
      { errors: [{ code: 'INVALID_TOKEN', message: 'Reset link is invalid or has expired.' }] },
      400,
    );
  }

  const policyFailure = await checkNewPassword(c, input.password, { userInputs: [user.email], poolId: user.poolId });
  if (policyFailure) return c.json(passwordPolicyErrorBody(policyFailure), 400);

  const passwordHash = await hashPassword(input.password, targetPasswordPolicy(c.env as unknown as Record<string, unknown>));
  const sessionDbs = await sessionDatabases(c, user.id, siteId);
  // Single winner (#732): compare-and-swap on the session generation read
  // above. A concurrent request with the same link already bumped it, so
  // this one updates nothing and the link reads as spent.
  const won = await consumePasswordReset(db, {
    userId: user.id,
    expectedTokenVersion: user.tokenVersion,
    passwordHash,
  });
  if (!won) {
    return c.json(
      { errors: [{ code: 'INVALID_TOKEN', message: 'Reset link is invalid or has expired.' }] },
      400,
    );
  }

  // Revoke all refresh tokens, on every site (the password is global), so a
  // stolen session cannot be silently renewed after the owner resets it.
  for (const sessions of sessionDbs) await revokeAllRefreshTokensEverywhere(sessions, user.id);
  emitAuthEvent(c, { type: 'session.revoked', userId: user.id, scope: 'all', reason: 'password_changed' });

  await new AuditLogger({ db, siteId }).write({
    event: 'password_reset_completed',
    actorEmail: user.email,
    ip,
    userAgent,
    requestId: c.get('requestId') ?? null,
    metadata: { userId: user.id, siteId },
  });

  return c.json({ data: { status: 'reset' } });
});

const acceptInviteSchema = z.object({
  token: z.string().min(1),
  // Bounded here; the password policy (#733) runs once the token is valid.
  password: NewPasswordInputSchema,
  firstName: z.string().trim().min(1).max(100).optional(),
  lastName: z.string().trim().min(1).max(100).optional(),
});

/**
 * `POST /api/v1/auth/accept-invite` — public. Consumes the link from a
 * teammate-invite email ({@link import('../services/auth/invite-accept')}):
 * sets the invitee's first password and flips the account `invited → active`
 * in one conditional update, so the link is single use. The invitee then signs
 * in normally (2FA enrollment rules apply as for any account).
 *
 * The token is not tied to the request tenant: the account is
 * instance-global, the token is signed and audience-pinned, and the Studio
 * page that consumes it has no site context before the first sign-in. The
 * response carries the admin path so that page can send the invitee to the
 * login screen.
 */
authRouter.post('/accept-invite', async (c) => {
  const db = c.get('db');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  const rate = await checkAuthFlowRate(c.get('runtime'), 'invite-accept-rate', c.get('siteId'), ip, TOKEN_CONSUME_RATE_LIMIT);
  if (!rate.allowed) {
    return rateLimitedResponse(c, rate.retryAfterSeconds, 'Too many requests. Please try again later.');
  }

  const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
  if (!jwtSecret) {
    return c.json(
      { errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] },
      500,
    );
  }

  const read = await readJsonBody(c, acceptInviteSchema);
  if (!read.ok) return read.res;
  const input = read.data;

  const invalid = () =>
    c.json(
      {
        errors: [
          {
            code: 'INVALID_TOKEN',
            message: 'This invitation link is invalid, expired or already used. Ask for a new invitation.',
          },
        ],
      },
      400,
    );

  const claims = await verifyInviteAcceptToken(input.token, jwtSecret);
  if (!claims) return invalid();

  const [invitee] = await db
    .select({ id: users.id, address: users.email, firstName: users.firstName, lastName: users.lastName, poolId: users.poolId })
    .from(users)
    .where(eq(users.id, claims.userId))
    .limit(1);
  if (!invitee) return invalid();
  // A link minted for a site-only account may have gone out through that
  // site's own template, which its admin edits. Once the account reaches
  // beyond the site (another site's membership, an organization) such a link
  // would hand that admin an account that opens more than their site.
  if (!claims.beyondSite && (await reachesBeyondSite(systemDbFor(c), invitee.id, claims.siteId))) {
    return invalid();
  }

  const policyFailure = await checkNewPassword(c, input.password, {
    userInputs: [invitee.address, input.firstName ?? invitee.firstName ?? '', input.lastName ?? invitee.lastName ?? ''],
    poolId: invitee.poolId,
  });
  if (policyFailure) return c.json(passwordPolicyErrorBody(policyFailure), 400);

  const passwordHash = await hashPassword(input.password, targetPasswordPolicy(c.env as unknown as Record<string, unknown>));
  const won = await consumeInviteAccept(db, {
    userId: invitee.id,
    passwordHash,
    firstName: input.firstName,
    lastName: input.lastName,
  });
  if (!won) return invalid();

  await new AuditLogger({ db, siteId: claims.siteId }).write({
    event: 'invite_accepted',
    actorEmail: invitee.address,
    ip,
    userAgent,
    requestId: c.get('requestId') ?? null,
    metadata: { userId: invitee.id, siteId: claims.siteId },
  });

  const [state] = await db
    .select({ adminPath: systemState.adminPath })
    .from(systemState)
    .where(eq(systemState.id, 'singleton'))
    .limit(1);

  return c.json({ data: { status: 'accepted', email: invitee.address, adminPath: state?.adminPath ?? null } });
});


const siteInviteSchema = z.object({
  token: z.string().min(1),
  /** `preview` only reads what the link is for; `accept` joins the site. */
  action: z.enum(['preview', 'accept']),
});

/**
 * `POST /api/v1/auth/site-invite` — public. Consumes the consent link an
 * existing account gets when a site invites it
 * ({@link import('../services/auth/site-join')}). The account is not added to
 * the site until its owner opens the link and confirms: `preview` returns the
 * site name and the invited address for the Studio page to show, `accept`
 * creates the membership with the role the inviter picked (dropped if that
 * role no longer belongs to the site).
 *
 * Holding the link proves control of the mailbox, as for every other emailed
 * link. Accepting twice is a no-op; a removal from the site recorded after the
 * link was minted voids it, so a removed member cannot rejoin with an old link.
 */
authRouter.post('/site-invite', async (c) => {
  const db = c.get('db');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  const rate = await checkAuthFlowRate(c.get('runtime'), 'site-invite-rate', c.get('siteId'), ip, TOKEN_CONSUME_RATE_LIMIT);
  if (!rate.allowed) {
    return rateLimitedResponse(c, rate.retryAfterSeconds, 'Too many requests. Please try again later.');
  }

  const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
  if (!jwtSecret) {
    return c.json(
      { errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] },
      500,
    );
  }

  const read = await readJsonBody(c, siteInviteSchema);
  if (!read.ok) return read.res;
  const input = read.data;

  const invalid = () =>
    c.json(
      {
        errors: [
          {
            code: 'INVALID_TOKEN',
            message: 'This invitation link is invalid or expired. Ask for a new invitation.',
          },
        ],
      },
      400,
    );

  const claims = await verifySiteJoinToken(input.token, jwtSecret);
  if (!claims) return invalid();

  const [account] = await db
    .select({ id: users.id, address: users.email, status: users.status })
    .from(users)
    .where(eq(users.id, claims.userId))
    .limit(1);
  if (!account || account.status === 'deleted') return invalid();
  const [site] = await db
    .select({ id: sites.id, title: sites.displayTitle })
    .from(sites)
    .where(eq(sites.id, claims.siteId))
    .limit(1);
  if (!site) return invalid();

  const [removal] = await db
    .select({ removedAt: userSiteRemovals.removedAt })
    .from(userSiteRemovals)
    .where(and(eq(userSiteRemovals.siteId, site.id), eq(userSiteRemovals.userId, account.id)))
    .limit(1);
  if (removal && removal.removedAt.getTime() >= claims.issuedAt * 1000) return invalid();

  if (input.action === 'preview') {
    return c.json({ data: { siteName: site.title ?? null, email: account.address } });
  }

  const roleId = claims.roleId && (await roleBelongsToSite(db, site.id, claims.roleId)) ? claims.roleId : null;
  let joined: boolean;
  try {
    const rows = await db
      .insert(userSites)
      .values({ userId: account.id, siteId: site.id, roleId })
      .onConflictDoNothing({ target: [userSites.userId, userSites.siteId] })
      .returning({ userId: userSites.userId });
    joined = rows.length > 0;
  } catch (err) {
    if (!isEmailIdentityConflict(err)) throw err;
    return c.json(
      { errors: [{ code: 'EMAIL_IDENTITY_CONFLICT', message: 'This mailbox is already a member of this site under another address.' }] },
      409,
    );
  }

  if (joined) {
    // The link's site, not the request's: the account filter (#1183) keys by it.
    await noteSiteMembers(
      { db, runtime: c.get('runtime'), env: c.env as unknown as AccountFilterEnv },
      site.id,
      [account.id],
    );
    await bumpPermissionVersion(c, site.id);
    await new AuditLogger({ db, siteId: site.id }).write({
      event: 'site_invite_accepted',
      actorEmail: account.address,
      ip,
      userAgent,
      requestId: c.get('requestId') ?? null,
      metadata: { userId: account.id, siteId: site.id, roleId },
    });
  }

  const [state] = await db
    .select({ adminPath: systemState.adminPath })
    .from(systemState)
    .where(eq(systemState.id, 'singleton'))
    .limit(1);

  return c.json({ data: { status: joined ? 'joined' : 'already_member', siteName: site.title ?? null, adminPath: state?.adminPath ?? null } });
});

// Login Guard middleware (admin-setup-wizard task 6.1; Req 7.3, 8.3;
// design §6.2). Mounted on `/login` only — the rate-limit and account
// lockout checks are scoped to this single route. The middleware
// reads `c.req.json()` to peek at the email; Hono caches the parsed
// body so the handler below re-reads the same payload without an
// extra parse.
authRouter.use('/login', loginGuardMiddleware());

/**
 * Lazily-built dummy PBKDF2 hash, computed once per process.
 *
 * Used for the no-such-user branch of `/login` so the response time
 * profile matches the password-verify branch (Req 7.5 — no user
 * enumeration). Without this, an attacker could distinguish "email
 * exists" from "email doesn't exist" by timing the response: the
 * existing-email branch spends ~100ms on PBKDF2 while the missing-
 * email branch returns immediately.
 *
 * The hash is over a string the user can never type in (a random
 * 32-byte value), so {@link verifyPassword} always returns `false`.
 * The dummy hash is computed lazily on the first failed login so the
 * cold-start cost doesn't pad the first successful login.
 */
// Keyed by work factor (#994): the dummy must cost what a real account's hash
// costs (per scheme and cost, B230), or a different policy would make unknown emails
// answer faster than known ones.
const DUMMY_PASSWORD_HASHES = new Map<string, string>();
async function getDummyPasswordHash(policy: PasswordHashPolicy): Promise<string> {
  const cached = DUMMY_PASSWORD_HASHES.get(passwordPolicyKey(policy));
  if (cached) return cached;
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const seedStr = Array.from(seed)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  const hash = await hashPassword(seedStr, policy);
  DUMMY_PASSWORD_HASHES.set(passwordPolicyKey(policy), hash);
  return hash;
}

/**
 * Artificial login-failure stall (Directus parity: `LOGIN_STALL_TIME`).
 *
 * Distinct from the dummy-hash timing parity above: that one makes the
 * "no such user" and "wrong password" branches take the *same* time so
 * an attacker can't enumerate accounts. This one floors *both* failure
 * branches at a fixed wall clock (`policy.loginStallMs`, default 500ms)
 * so each credential guess is deliberately slow — a brute-force speed
 * brake layered on top of the rate-limit / lockout guard.
 *
 * We resolve a plain `setTimeout` promise and `await` it before the
 * route returns the 401. This is intentionally a wall-clock delay, not
 * busy work: on Node it parks the request, and on Cloudflare Workers it
 * holds the response without consuming CPU budget (idle time inside a
 * fetch handler isn't billed as CPU). `0` skips the timer entirely so a
 * disabled stall adds no overhead and no extra microtask tick.
 */
export async function stallLoginFailure(stallMs: number): Promise<void> {
  if (!Number.isFinite(stallMs) || stallMs <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, stallMs));
}

// Custom Login (for Frontend Users)
authRouter.post('/login', async (c) => {
  const db = c.get('db');
  const jwtSecret = c.env.JWT_SECRET;
  if (!jwtSecret) {
    return c.json(
      { errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] },
      500
    );
  }
  const sessionSigner = await resolveSessionTokenSigner(c, jwtSecret);
  if (!sessionSigner) return c.json(SIGNING_KEY_INVALID, 500);

  // Hono caches the parsed body, so this re-read doesn't re-parse the
  // stream that the LoginGuard middleware consumed.
  const read = await readJsonBody(c, loginSchema);
  if (!read.ok) return read.res;
  const input = read.data;

  // Bot protection (#1261), before the account lookup so the answer
  // never depends on the email. Staff sign-in is out of scope: a staff-realm
  // request without a token is deferred, and refused below like a wrong
  // password if the account turns out to be an end user, so naming the realm
  // is no way around the captcha. Studio and the native shell send no token.
  const captcha = await enforceCaptcha(c, 'login', { deferWithoutToken: input.realm === 'studio' });
  if (!captcha.ok) return captcha.res;

  // Email normalisation (admin-setup-wizard Req 7.1, design §6.5):
  // delegate to the shared `normalizeEmail` helper so the
  // sliding-window counter (`loginAttempts.emailLower`), the
  // no-enumeration `users` SELECT, and the LoginGuard middleware all
  // key on the exact same canonical form. Drift across these call
  // sites would silently break lockout transitions.
  const emailLower = normalizeEmail(input.email);
  // Identity pools (#1202): the realm is resolved BEFORE the account. On a
  // site with its own pool, `studio` reads staff (default pool) and
  // `frontend` (or no realm) the site's end users; elsewhere the default pool.
  const pool = await resolveRealmPool(db, c.get('siteId'), input.realm);
  // #794: resolve the account under the instance email identity mode
  // (`root` mode matches any +tag / Gmail-dot alias of the stored address).
  const emailMatch = (await emailLookup(db, emailLower, pool.poolId)).where;
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  // Resolve the policy + counter once per request. Both are cheap to
  // construct (the counter is just a wrapper around `db`), and we
  // want the failure hook and the IP/threshold checks to use the
  // exact same instance.
  const instancePolicy = await loadLockoutPolicyFromSettings(db).catch(
    () => freshStandardPolicy(),
  );
  // A pool may only tighten the per-account lockout (#1202).
  const policy = pool.pooled
    ? mergeLockoutPolicy(instancePolicy, await loadPoolPolicy(db, pool.poolId))
    : instancePolicy;
  const counter = createCounterStore(db, readCounterEnv(c.env));

  // Notification wiring (task 9.5; Req 13.1; design §6.3). Resolve the
  // process-level dispatcher and register the email + webhook channels
  // from the current env + policy. The `notify` bundle is threaded
  // into the LoginGuard hooks so the four security events
  // (`user_locked`, `ip_blocked`, `anomaly_triggered`, `anomaly_lock`)
  // reach `policy.notifyChannels`. Dispatch is best-effort and
  // non-blocking — the hooks swallow any delivery error so a failed
  // notification can never fail the login (Req 13.4). The dispatcher
  // singleton owns its own background drain on Node; the Workers drain
  // path (`ctx.waitUntil`) is task 9.6.
  const dispatcher = getSecurityNotificationDispatcher(c.env, policy);
  // Audit wiring (task 11.2; Req 15.1, 15.2; design §10.1). Construct
  // one AuditLogger per request bound to the per-request Drizzle client
  // and thread it into the LoginGuard hooks via the same `notify`
  // bundle that carries the dispatcher. `AuditLogger.write` is
  // best-effort + never-throws, so the audit entries the hooks emit
  // (`login_failed`, `login_success`, `user_locked`, `ip_blocked`,
  // `anomaly_triggered`) can never break the login flow. `requestId` is
  // resolved from the context (populated by the `audit-context`
  // middleware) so each audit row carries its correlation id.
  const audit = new AuditLogger({ db, siteId: c.get('siteId') });
  const notify: NotificationDeps = {
    dispatcher,
    notifyChannels: policy.notifyChannels,
    audit,
    requestId: c.get('requestId'),
  };

  // Look the user up case-insensitively so a `Foo@Example.com` row
  // matches a `foo@example.com` request body. This matches the
  // future `users_email_lower_unique` index from design §3.1.
  const [user] = await db
    .select()
    .from(users)
    .where(emailMatch)
    .limit(1);

  if (!user || !user.passwordHash) {
    // Run a PBKDF2 verify against the dummy hash so the
    // missing-user branch matches the existing-user branch in CPU
    // time (Req 7.5). The verify always returns false, but we don't
    // even check the result — the only point is the wall clock.
    await verifyPassword(input.password, await getDummyPasswordHash(targetPasswordPolicy(c.env as unknown as Record<string, unknown>)));

    await recordLoginFailure(
      db,
      counter,
      policy,
      {
        email: emailLower,
        ip,
        reason: 'invalid_credentials',
        userAgent,
        userId: null,
        ...poolClaim(pool.poolId),
      },
      new Date(),
      notify,
    );

    // Workers runtime: keep any queued notifications alive past the
    // response via ctx.waitUntil (task 9.6). No-op on Node / tests.
    scheduleWorkersDrain(c, dispatcher, c.env);

    // Brute-force speed brake (Directus `LOGIN_STALL_TIME` parity). The
    // audit/counter writes above already happened; we only delay the
    // 401 the client sees. Runs after `scheduleWorkersDrain` so the
    // background notification drain isn't held behind the stall.
    await stallLoginFailure(policy.loginStallMs);

    return c.json(
      { errors: [{ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' }] },
      401
    );
  }

  // Counter/lockout key for a resolved account (#794): its stored address,
  // not the typed one. Under `root` mode the typed address may be any alias
  // of the account; keying on it would split the failure count per alias and
  // let alias rotation dodge the per-user lockout. Under `exact` the two are
  // identical (`email_canonical = lower(email)`).
  const accountEmail = normalizeEmail(user.email);

  // A locked end user of a site's own pool (#1250, item 9) is answered exactly
  // like a wrong password: same work (a verify against the dummy hash, never
  // the account's own, so a lockout is not a password oracle), same counters,
  // same stall, same body. Staff and default-pool accounts are answered 423
  // ACCOUNT_LOCKED by the LoginGuard before they get here.
  if (pool.poolId !== DEFAULT_IDENTITY_POOL_ID && user.lockedUntil && user.lockedUntil.getTime() > Date.now()) {
    await verifyPassword(input.password, await getDummyPasswordHash(targetPasswordPolicy(c.env as unknown as Record<string, unknown>)));
    await recordLoginFailure(
      db,
      counter,
      policy,
      {
        email: accountEmail,
        ip,
        reason: 'account_locked',
        userAgent,
        userId: user.id,
        ...poolClaim(pool.poolId),
        keepLock: true,
      },
      new Date(),
      notify,
    );
    emitAuthEvent(c, { type: 'user.login_failed', userId: user.id, reason: 'invalid_credentials' });
    scheduleWorkersDrain(c, dispatcher, c.env);
    await stallLoginFailure(policy.loginStallMs);
    return c.json(
      { errors: [{ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' }] },
      401
    );
  }

  const isValid = await verifyPassword(input.password, user.passwordHash);
  if (!isValid) {
    await recordLoginFailure(
      db,
      counter,
      policy,
      {
        email: accountEmail,
        ip,
        reason: 'invalid_credentials',
        userAgent,
        userId: user.id,
        ...poolClaim(pool.poolId),
      },
      new Date(),
      notify,
    );
    emitAuthEvent(c, { type: 'user.login_failed', userId: user.id, reason: 'invalid_credentials' });

    // Workers runtime: drain queued notifications after the response.
    scheduleWorkersDrain(c, dispatcher, c.env);

    // Brute-force speed brake (Directus `LOGIN_STALL_TIME` parity) — see
    // the no-such-user branch above. Same fixed wall clock so the two
    // INVALID_CREDENTIALS branches stay timing-indistinguishable.
    await stallLoginFailure(policy.loginStallMs);

    return c.json(
      { errors: [{ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' }] },
      401
    );
  }

  // A staff-realm request that skipped the captcha (#1261) learns nothing
  // about the account until it is known to be staff: every other outcome past
  // the password check (end user, not a member here, not active) is answered
  // exactly like a wrong password, so the deferral is no password oracle.
  const deferred = captcha.decision.kind === 'deferred';
  const refuseDeferred = async (): Promise<Response> => {
    await recordLoginFailure(
      db,
      counter,
      policy,
      {
        email: accountEmail,
        ip,
        reason: 'invalid_credentials',
        userAgent,
        userId: user.id,
        ...poolClaim(pool.poolId),
      },
      new Date(),
      notify,
    );
    scheduleWorkersDrain(c, dispatcher, c.env);
    await stallLoginFailure(policy.loginStallMs);
    return c.json(
      { errors: [{ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' }] },
      401
    );
  };

  // A self-registrant that has not opened its verification link yet is
  // `invited` with a password: told apart from a suspended account (#1250,
  // item 4), and only after the right password, so the state of an account
  // is never told to someone who cannot sign in to it.
  // Not while deferred: that answer is only for a request that passed the captcha.
  if (user.status === 'invited' && user.passwordHash && !deferred) {
    return c.json(
      {
        errors: [
          {
            code: 'ACCOUNT_NOT_VERIFIED',
            message: 'This account has not verified its email address yet. Verify it, then sign in.',
          },
        ],
      },
      403,
    );
  }
  if (user.status !== 'active' && !deferred) {
    return c.json(
      { errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] },
      403,
    );
  }

  // Re-hash on a successful login when the stored hash uses a weaker or different
  // scheme or cost than the configured target (#994, B230). Best-effort: a failed write
  // never fails the login, and the password itself is unchanged, so sessions
  // and tokenVersion are left alone.
  const targetPolicy = targetPasswordPolicy(c.env as unknown as Record<string, unknown>);
  if (user.status === 'active' && passwordNeedsRehash(user.passwordHash, targetPolicy)) {
    try {
      await db
        .update(users)
        .set({ passwordHash: await hashPassword(input.password, targetPolicy) })
        .where(eq(users.id, user.id));
    } catch (err) {
      console.warn('[auth] password re-hash failed', formatSafeError(err));
    }
  }

  const siteId = c.get('siteId');
  // An end user of a pooled site (#1202): membership only, always `frontend`,
  // never an inherited organization role or Studio access.
  const pooledAccount = isPooledAccount(user);
  const [membership] = await systemDbFor(c)
    .select({ roleId: userSites.roleId, organizationRole: organizationRoleExpression(user.id, siteId) })
    .from(userSites)
    .where(and(eq(userSites.userId, user.id), eq(userSites.siteId, siteId)))
    .limit(1);
  // Use live organization authority even when the user also has a weaker direct
  // site role. This only grants the Studio realm to organization owner/admin.
  const inherited = !pooledAccount && !user.isBootstrap && (membership?.organizationRole === 'owner' || membership?.organizationRole === 'admin'
    || (!membership && await organizationRoleForSite(systemDbFor(c), user.id, siteId)));

  if (!membership && (pooledAccount || (!user.isBootstrap && !inherited))) {
    if (deferred) return refuseDeferred();
    return c.json(
      { errors: [{ code: 'TENANT_ACCESS_DENIED', message: 'This account is not a member of the selected site.' }] },
      403,
    );
  }

  const tokenRoles = !pooledAccount && (user.isBootstrap || inherited) ? ['admin'] : [membership?.roleId ?? 'member'];

  // Resolve the token AUDIENCE (`aud` claim) from the principal's realm.
  // The bootstrap admin and any role with `appAccess` get a `studio`
  // token; everyone else (subscribers / appAccess-less roles) gets a
  // `frontend` token that `withStudioAccess` refuses. This is computed
  // here — at sign time — so the wall holds regardless of how the policy
  // bundle is later evaluated. See `services/auth/token-audience.ts`.
  let appAccess = !pooledAccount && (user.isBootstrap || Boolean(inherited));
  if (!pooledAccount && !appAccess && membership?.roleId) {
    const [roleRow] = await db
      .select({ appAccess: roles.appAccess })
      .from(roles)
      .where(and(eq(roles.id, membership.roleId), eq(roles.siteId, siteId)))
      .limit(1);
    appAccess = roleRow?.appAccess ?? false;
  }
  const audience = appAccess ? TOKEN_AUDIENCE.studio : TOKEN_AUDIENCE.frontend;

  // An end user who skipped the captcha by naming the staff realm (#1261).
  if (deferred && audience === TOKEN_AUDIENCE.frontend) return refuseDeferred();
  // A staff account that is not active: its own answer, as without captcha.
  if (user.status !== 'active') {
    return c.json(
      { errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] },
      403,
    );
  }

  // Frontend second factors (#145). Read only for a frontend sign-in, so the
  // Studio path is untouched; a read failure refuses the sign-in (fail
  // closed) rather than skipping a factor the site may require.
  let frontendPolicy: FrontendMfaPolicy = FRONTEND_MFA_OFF;
  if (audience === TOKEN_AUDIENCE.frontend) {
    const loaded = await frontendPolicyFor(c, siteId);
    if (!loaded.ok) return loaded.res;
    frontendPolicy = loaded.policy;
  }

  // ── Anomaly detection (task 8.1; Req 12.2-12.5; design §8.5) ───────
  //
  // The credentials are valid, but before we issue the JWT we need to
  // check whether the request looks suspicious enough that the
  // configured `anomalyAction` says we should reject it (or at least
  // record it for audit). The detectors share the same
  // `LoginAttemptDraft` so the geo/device modules can populate
  // `countryCode`, `geoLookupStatus`, `deviceFingerprint`,
  // `deviceLookupStatus` as a side effect of scoring — we then hand
  // the draft to whichever hook persists the row, ensuring a single
  // canonical `login_attempts` insert per attempt.
  //
  // `runDetectors` runs the three subscores under policy gating; an
  // axis with `*AnomalyEnabled=false` short-circuits to
  // `DISABLED_SUBSCORE` without invoking the detector function. If
  // the aggregator throws (DB pool blip during baseline read, MMDB
  // open failure mid-request), we fall back to "no anomaly": the
  // detector contract is "must never block a successful login because
  // of its own infrastructure" (design §8 final paragraph).
  const acceptLanguage = c.req.header('accept-language') ?? '';
  const attempt: LoginAttemptDraft = {};
  const geoFn = createGeoSubscore(db);
  const timeFn = createTimeSubscore(db);
  const deviceFn = createDeviceSubscore(db);

  let anomaly: { score: number; baselineWarmup: boolean };
  try {
    anomaly = await runDetectors({
      policy,
      geoSubscoreFn: () => geoFn(user.id, ip, attempt),
      timeSubscoreFn: () => timeFn(user.id, new Date()),
      deviceSubscoreFn: () =>
        deviceFn(user.id, userAgent ?? '', acceptLanguage, attempt),
    });
  } catch (err) {
    // Detector or baseline-loader failed unexpectedly. Fall through
    // to the safe "no anomaly" branch so the login succeeds, but
    // surface the failure on the warn channel so operators can
    // investigate. Phase F (task 11.2) will replace this with a
    // proper audit entry.
    // eslint-disable-next-line no-console
    console.warn('[anomaly] detector run failed; treating as no anomaly', formatSafeError(err));
    anomaly = { score: 0, baselineWarmup: false };
  }

  const triggered =
    anomaly.score >= policy.anomalyScoreThreshold && !anomaly.baselineWarmup;

  if (triggered && policy.anomalyAction === 'lock') {
    // Req 12.3 — 423 ANOMALY_LOCK + bump users.lockedUntil so the
    // next attempt for this email sees ACCOUNT_LOCKED via the
    // LoginGuard middleware. No JWT is issued; the credentials may
    // be valid but the verdict is "this is not the legitimate user".
    await recordAnomalyBlock(db, policy, {
      userId: user.id,
      email: accountEmail,
      ip,
      userAgent,
      attempt,
      anomalyScore: anomaly.score,
      baselineWarmup: anomaly.baselineWarmup,
      action: 'lock',
    }, new Date(), notify);
    const retryAfterSeconds = Math.max(1, policy.userLockoutDurationSeconds);

    // Workers runtime: drain the anomaly_lock notification after the
    // response (task 9.6). No-op on Node / tests.
    scheduleWorkersDrain(c, dispatcher, c.env);

    // An end user of a site's own pool is answered like a wrong password, as
    // for a lockout above (#1250 item 9, #1252): 423 here is reached only
    // after the right password, so it would confirm it. The account's owner
    // still gets the recovery email.
    if (pool.poolId !== DEFAULT_IDENTITY_POOL_ID) {
      emitAuthEvent(c, { type: 'user.login_failed', userId: user.id, reason: 'invalid_credentials' });
      await stallLoginFailure(policy.loginStallMs);
      return c.json(
        { errors: [{ code: 'INVALID_CREDENTIALS', message: 'Invalid email or password.' }] },
        401,
      );
    }

    return c.json(
      {
        errors: [
          {
            code: 'ANOMALY_LOCK',
            message:
              'Login blocked due to a suspicious pattern. Check your email for a recovery link.',
            retryAfterSeconds,
          },
        ],
      },
      423,
    );
  }

  // Second factors the user can present: TOTP and/or passkeys (#735). A
  // frontend sign-in has none unless the site turned `auth.frontendMfa` on
  // (#145); then its methods and whether to challenge come from the site mode.
  let mfaMethods: string[] = [];
  let mustChallenge = false;
  let frontendFactorMissing = false;
  if (audience === TOKEN_AUDIENCE.studio) {
    mfaMethods = methodsOf(await loadStaffSecondFactors(db, user.id));
    mustChallenge = mfaMethods.length > 0;
  } else if (frontendPolicy.mode !== 'off') {
    const factors = await loadSecondFactors(db, user.id);
    const sitePasskeys = frontendPolicy.passkeys ? await countSitePasskeys(db, user.id, siteId) : 0;
    const step = decideFrontendLogin({
      policy: frontendPolicy,
      totp: factors.totp,
      sitePasskeys,
      anomalyTriggered: triggered,
    });
    mfaMethods = frontendMethods({ policy: frontendPolicy, totp: factors.totp, sitePasskeys });
    mustChallenge = step.action === 'challenge';
    frontendFactorMissing = step.action === 'refuse';
  }

  if (triggered && policy.anomalyAction === 'require_mfa') {
    if (mfaMethods.length > 0) {
      await recordAnomalyBlock(db, policy, {
        userId: user.id,
        email: accountEmail,
        ip,
        userAgent,
        attempt,
        anomalyScore: anomaly.score,
        baselineWarmup: anomaly.baselineWarmup,
        action: 'require_mfa',
      }, new Date(), notify);

      const challenge = await signMfaChallengeToken(
        { userId: user.id, siteId, loginAudience: audience, ...poolClaim(accountPoolId(user)) },
        jwtSecret,
      );
      return c.json({
        data: {
          status: 'mfa_required',
          challengeToken: challenge.token,
          expiresIn: challenge.expiresInSeconds,
          methods: mfaMethods,
        },
      });
    }

    // Req 12.4 — 401 MFA_REQUIRED when policy requires MFA but user has no TOTP yet.
    await recordAnomalyBlock(db, policy, {
      userId: user.id,
      email: accountEmail,
      ip,
      userAgent,
      attempt,
      anomalyScore: anomaly.score,
      baselineWarmup: anomaly.baselineWarmup,
      action: 'require_mfa',
    }, new Date(), notify);
    return c.json(
      {
        errors: [
          {
            code: 'MFA_REQUIRED',
            message: 'Multi-factor authentication is required to complete login.',
          },
        ],
      },
      401,
    );
  }

  // The site asks for a second factor (`risk` mode, anomaly) and the user has
  // none to give: same answer as the anomaly `require_mfa` path above.
  if (frontendFactorMissing) {
    return c.json(
      { errors: [{ code: 'MFA_REQUIRED', message: 'Multi-factor authentication is required to complete login.' }] },
      401,
    );
  }

  if (mustChallenge) {
    const challenge = await signMfaChallengeToken(
      { userId: user.id, siteId, loginAudience: audience, ...poolClaim(accountPoolId(user)) },
      jwtSecret,
    );
    return c.json({
      data: {
        status: 'mfa_required',
        challengeToken: challenge.token,
        expiresIn: challenge.expiresInSeconds,
        // Which second-factor endpoints will accept this token:
        // `totp` → POST /auth/verify-totp, `webauthn` → /auth/passkey/*,
        // `email_otp` → POST /auth/email-otp/send + /auth/verify-email-otp.
        methods: mfaMethods,
      },
    });
  }

  // Every factor this account needs is proved: the deployment's hooks decide
  // now, before anything records the sign-in as successful.
  const gate = await authorizeSession(c, {
    siteId,
    userId: user.id,
    email: user.email,
    audience,
    roles: tokenRoles,
    amr: ['pwd'],
  });
  if (!gate.ok) return gate.response;

  // Generate JWT token. The success hook records the attempt and
  // resets the counter; we run it before issuing the JWT so the
  // counter reset + baseline update are durable even if the token
  // sign happens to fail.
  //
  // `anomalyTriggered` is `true` for the `notify_only` action path
  // (Req 12.2) — the login was allowed but the anomaly is recorded
  // for audit + notification. Task 9.5 threads the dispatcher in via
  // `options.notify` so the `anomaly_triggered` event reaches the
  // operator's channels when (and only when) `anomalyTriggered` is set.
  // New-device check (#739) BEFORE the success hook folds this device into
  // the baseline; it also fills `attempt.deviceFingerprint` when the device
  // subscore is off so the baseline still learns the device.
  const newDevice = await detectNewDevice(db, user.id, userAgent, acceptLanguage, attempt);

  await recordLoginSuccess(db, {
    userId: user.id,
    email: accountEmail,
    ...poolClaim(pool.poolId),
    ip,
    userAgent,
    attempt,
    anomalyScore: anomaly.score,
    anomalyTriggered: triggered && policy.anomalyAction === 'notify_only',
    baselineWarmup: anomaly.baselineWarmup,
    method: 'password',
  }, { notify });

  // Session lifetimes of the account's pool (#1202); none for the default pool.
  const sessionLimits = await poolSessionLimits(db, accountPoolId(user));
  const sessionId = newSessionId();
  // Mint the rotating refresh token (new family) that silently renews the
  // short access token below. Delivered via httpOnly cookie AND the body.
  const refresh = await issueRefreshToken(
    db,
    {
      siteId,
      userId: user.id,
      audience,
      ip,
      userAgent,
      familyId: sessionId,
      // Carried on rotation, so a renewed token says `pwd` too (#1250, item 12).
      amr: ['pwd'],
      ...(sessionLimits.refreshTtlSeconds !== undefined ? { maxTtlSeconds: sessionLimits.refreshTtlSeconds } : {}),
    },
    c.env,
  );
  const token = await sessionSigner.sign(
    {
      // First, so a claim the CMS signs itself always wins.
      ...gate.claims,
      userId: user.id,
      email: user.email,
      roles: tokenRoles,
      siteId,
      // Session generation at sign time; auth rejects tokens whose value is
      // older than the stored one (revocation on password change/reset).
      tokenVersion: user.tokenVersion ?? 0,
      // Session id (= refresh-token family). The auth middleware rejects the
      // access token as soon as this session is revoked (#730).
      sid: sessionId,
      // Authentication methods (RFC 8176): a password alone (#1250, item 12).
      amr: ['pwd'],
    },
    audience,
    // Never past the session minted above (#1250, item 25).
    capTtlAtSessionExpiry(capTtl(sessionTtlFor(audience, c.env), sessionLimits.accessTtlSeconds), refresh.expiresAt),
  );
  setRefreshCookie(c, refresh.token, audience);
  emitAuthEvent(c, { type: 'user.login', userId: user.id, sessionId, audience, amr: ['pwd'] });

  // New-device email (#739): detached from the response, rate-limited per
  // user, never changes this response.
  scheduleNewDeviceNotice(c, newDevice, {
    siteId,
    userId: user.id,
    email: user.email,
    audience,
    ip,
    userAgent,
    countryCode: attempt.countryCode ?? null,
  });

  // Workers runtime: keep any queued notification (e.g. an
  // anomaly_triggered from the notify_only path) alive past the
  // response via ctx.waitUntil (task 9.6). No-op on Node / tests.
  scheduleWorkersDrain(c, dispatcher, c.env);

  return c.json({
    data: {
      token,
      refreshToken: refresh.token,
      refreshTokenExpiresAt: refresh.expiresAt.toISOString(),
      user: {
        id: user.id,
        email: user.email,
        firstName: user.firstName,
        lastName: user.lastName,
        avatar: user.avatar,
      },
    },
  });
});

/**
 * Custom claims for a renewal. A token that names no live session, or an
 * account without access, gets none: the rotation that follows refuses it.
 */
async function refreshClaims(c: Context<AppEnv>, rawToken: string) {
  const none = { ok: true as const, value: {} };
  const siteId = c.get('siteId');
  const live = await peekRefreshToken(c.get('db'), rawToken, siteId);
  if (!live) return none;
  const [user] = await c.get('db')
    .select({ id: users.id, email: users.email, status: users.status, isBootstrap: users.isBootstrap, poolId: users.poolId })
    .from(users)
    .where(eq(users.id, live.userId))
    .limit(1);
  if (!user || user.status !== 'active') return none;
  const realm = await resolveTokenRealm(c, user, siteId);
  if (!realm) return none;
  return customClaimsFor(c, 'refresh', {
    siteId,
    userId: user.id,
    email: user.email,
    audience: realm.audience,
    roles: realm.roles,
    amr: live.amr?.length ? live.amr : ['pwd'],
  });
}

/**
 * Silent session renewal. Verifies + rotates the presented refresh token
 * (cookie or body) and returns a fresh access JWT plus the rotated refresh
 * token. Public (the refresh token itself is the credential). Reuse of a
 * revoked token revokes the whole family and clears the cookie.
 */
authRouter.post('/refresh', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const ip = extractClientIp(c);
  const userAgent = c.req.header('user-agent') ?? null;

  const jwtSecret = c.env.JWT_SECRET || process.env.JWT_SECRET;
  if (!jwtSecret) {
    return c.json(
      { errors: [{ code: 'AUTH_NOT_CONFIGURED', message: 'JWT_SECRET configuration missing.' }] },
      500,
    );
  }
  const sessionSigner = await resolveSessionTokenSigner(c, jwtSecret);
  if (!sessionSigner) return c.json(SIGNING_KEY_INVALID, 500);

  // Body is optional — the token may arrive only via the cookie.
  let body: { refreshToken?: unknown } | undefined;
  try {
    body = await c.req.json();
  } catch {
    body = undefined;
  }
  const presented = readRefreshToken(c, body);
  if (!presented.token) {
    return c.json(
      { errors: [{ code: 'NO_REFRESH_TOKEN', message: 'No refresh token provided.' }] },
      401,
    );
  }
  if (!cookieCsrfOk(c, presented.source)) {
    return c.json(
      {
        errors: [
          { code: 'CSRF_REQUIRED', message: `Missing ${REFRESH_CSRF_HEADER} header for cookie-based refresh.` },
        ],
      },
      403,
    );
  }

  // The token hook runs before the rotation: refusing afterwards would leave the
  // client with a spent refresh token, and a hook outage would sign everyone out.
  let customClaims: Record<string, unknown> = {};
  if (hasTokenHook()) {
    const custom = await refreshClaims(c, presented.token);
    if (!custom.ok) return hookRefusalResponse(c, custom.refusal, 'SIGN_IN_DENIED');
    customClaims = custom.value;
  }

  // A frontend session on a site with its own identity pool renews under the
  // pool's (stricter) refresh lifetime (#1202). No pool: no extra cap.
  const sitePool = await resolvePoolForSite(db, siteId);
  const siteSessionLimits = sitePool ? await poolSessionLimits(db, sitePool) : {};
  const outcome = await rotateRefreshToken(
    db,
    {
      rawToken: presented.token,
      siteId,
      ip,
      userAgent,
      ...(siteSessionLimits.refreshTtlSeconds !== undefined
        ? { frontendMaxTtlSeconds: siteSessionLimits.refreshTtlSeconds }
        : {}),
      // Same client refreshing twice at once (two tabs, two serverless
      // instances) gets the same successor instead of a reuse revoke.
      // Frontend realm only by default; staff keep strict reuse detection.
      graceSeconds: refreshGraceSecondsByRealm(c.env),
      graceKey: jwtSecret,
    },
    c.env,
  );
  if (!outcome.ok) {
    clearRefreshCookie(c);
    if (outcome.reason === 'reuse') {
      await new AuditLogger({ db, siteId }).write({
        event: 'refresh_token_reuse_detected',
        ip,
        userAgent,
        requestId: c.get('requestId') ?? null,
        // `userId` (the family owner) puts the event in that user's
        // security history (#739); no token material is recorded.
        metadata: { siteId, ...(outcome.userId ? { userId: outcome.userId } : {}) },
      });
      if (outcome.userId) {
        emitAuthEvent(c, { type: 'session.revoked', userId: outcome.userId, scope: 'one', reason: 'token_reuse' });
      }
    }
    return c.json(
      { errors: [{ code: 'INVALID_REFRESH_TOKEN', message: 'Refresh token is invalid or expired.' }] },
      401,
    );
  }

  // Re-resolve the user so the new access token reflects current state
  // (e.g. a now-suspended account cannot keep renewing).
  const [user] = await db
    .select({
      id: users.id,
      email: users.email,
      status: users.status,
      isBootstrap: users.isBootstrap,
      tokenVersion: users.tokenVersion,
      poolId: users.poolId,
    })
    .from(users)
    .where(eq(users.id, outcome.userId))
    .limit(1);
  if (!user || user.status !== 'active') {
    await revokeAllRefreshTokens(db, siteId, outcome.userId);
    emitAuthEvent(c, { type: 'session.revoked', userId: outcome.userId, scope: 'all', reason: 'access_lost' });
    clearRefreshCookie(c);
    return c.json(
      { errors: [{ code: 'ACCOUNT_DISABLED', message: 'This account is not active.' }] },
      403,
    );
  }

  // Roles, realm and tenant membership are resolved again on every renewal (M4):
  // a user removed from the site must not keep minting access tokens for it,
  // and a role demoted out of Studio since login renews as a `frontend` token.
  const realm = await resolveTokenRealm(c, user, siteId);
  if (!realm) {
    await revokeAllRefreshTokens(db, siteId, outcome.userId);
    emitAuthEvent(c, { type: 'session.revoked', userId: outcome.userId, scope: 'all', reason: 'access_lost' });
    clearRefreshCookie(c);
    return c.json(
      { errors: [{ code: 'TENANT_ACCESS_DENIED', message: 'This account is not a member of the selected site.' }] },
      403,
    );
  }
  // A renewal may narrow the realm (a role demoted out of Studio renews as
  // `frontend`), never widen it. A `frontend` family was opened by a sign-in
  // that challenges no staff factor (social, email code, magic link, site
  // passkey); renewing it as `studio` handed Studio access, and the staff
  // role, to a session that never proved the account's second factor. A
  // member promoted since signing in ends this session and signs in again at
  // `/auth/login`, where that factor is challenged.
  if (realm.audience === TOKEN_AUDIENCE.studio && outcome.audience !== TOKEN_AUDIENCE.studio) {
    await revokeRefreshToken(db, outcome.token, siteId);
    emitAuthEvent(c, { type: 'session.revoked', userId: outcome.userId, scope: 'one', reason: 'access_lost' });
    clearRefreshCookie(c);
    return c.json(
      { errors: [{ code: 'SIGN_IN_REQUIRED', message: 'This account now signs in through the Studio. Sign in again.' }] },
      401,
    );
  }
  const { roles: tokenRoles, audience } = realm;

  // A grace answer skipped the hook above: the presented token was no longer
  // live, so it named no session. Ask again for the successor's session.
  if (outcome.grace && hasTokenHook()) {
    const custom = await refreshClaims(c, outcome.token);
    if (!custom.ok) return hookRefusalResponse(c, custom.refusal, 'SIGN_IN_DENIED');
    customClaims = custom.value;
  }

  const token = await sessionSigner.sign(
    {
      // First, so a claim the CMS signs itself always wins.
      ...customClaims,
      userId: user.id,
      email: user.email,
      roles: tokenRoles,
      siteId,
      // Session generation at sign time; auth rejects tokens whose value is
      // older than the stored one (revocation on password change/reset).
      tokenVersion: user.tokenVersion ?? 0,
      // Same session across rotation — see the login path.
      sid: outcome.familyId,
      // A family started by a second-factor login renews TFA-verified (#987).
      // Without this, `enforceTfa` refused the user as soon as the first
      // access token expired.
      // A frontend family's factor (an emailed code, a site passkey) never
      // counts for the Studio when the realm is upgraded on renewal (#145).
      ...(amrHasSecondFactor(outcome.amr)
        && !(audience === TOKEN_AUDIENCE.studio && outcome.audience !== TOKEN_AUDIENCE.studio)
        ? { tfaVerified: true, amr: outcome.amr }
        // A password-only family renews with `amr: ['pwd']` (#1250, item 12).
        // A family whose factor does not count here, or that recorded none,
        // carries no `amr`: a listed second factor would read as verified.
        : outcome.amr?.length && !amrHasSecondFactor(outcome.amr)
          ? { amr: outcome.amr }
          : {}),
    },
    audience,
    // Never past the session this renewal extends (#1250, item 25).
    capTtlAtSessionExpiry(
      isPooledAccount(user)
        ? capTtl(sessionTtlFor(audience, c.env), (await poolSessionLimits(db, accountPoolId(user))).accessTtlSeconds)
        : sessionTtlFor(audience, c.env),
      outcome.expiresAt,
    ),
  );
  setRefreshCookie(c, outcome.token, audience);

  // Every grace answer is on the record: normally two tabs refreshing at
  // once, but whoever holds a token rotated seconds ago and sends the same
  // User-Agent is answered too. Ids, the age and a keyed per-site hash of the
  // User-Agent only: no token, no IP, no raw User-Agent.
  if (outcome.grace) {
    const userAgentHash = userAgent ? await hashClientIdentifier(siteId, `ua:${userAgent}`, clientHashSecret(c.env)) : null;
    const graceAgeMs = outcome.graceAgeMs ?? 0;
    await new AuditLogger({ db, siteId }).write({
      event: 'refresh_grace_used',
      requestId: c.get('requestId') ?? null,
      metadata: { siteId, userId: outcome.userId, sessionId: outcome.familyId, realm: outcome.audience, graceAgeMs, userAgentHash },
    });
    emitAuthEvent(c, {
      type: 'session.refresh_grace',
      userId: outcome.userId,
      sessionId: outcome.familyId,
      audience: outcome.audience,
      graceAgeMs,
      userAgentHash,
    });
  }

  return c.json({
    data: {
      token,
      refreshToken: outcome.token,
      refreshTokenExpiresAt: outcome.expiresAt.toISOString(),
    },
  });
});

/**
 * Logout — revoke the presented refresh token's whole family and clear the
 * cookie. Public + idempotent (a missing/已-revoked token still returns ok).
 */
authRouter.post('/logout', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  let body: { refreshToken?: unknown } | undefined;
  try {
    body = await c.req.json();
  } catch {
    body = undefined;
  }
  const presented = readRefreshToken(c, body);
  if (!cookieCsrfOk(c, presented.source)) {
    return c.json(
      {
        errors: [
          { code: 'CSRF_REQUIRED', message: `Missing ${REFRESH_CSRF_HEADER} header for cookie-based logout.` },
        ],
      },
      403,
    );
  }
  if (presented.token) {
    const owner = await peekRefreshToken(db, presented.token, siteId);
    if ((await revokeRefreshToken(db, presented.token, siteId)) && owner) {
      emitAuthEvent(c, { type: 'session.revoked', userId: owner.userId, scope: 'one', reason: 'sign_out' });
    }
  }
  clearRefreshCookie(c);
  return c.json({ data: { status: 'logged_out' } });
});

/**
 * Pluck the optional `LUMIBASE_REDIS_URL` env value into the shape
 * `createCounterStore` expects. The Cloudflare Workers `c.env` is
 * typed as a known set of bindings, but at runtime it's just an
 * object with the operator's vars; we widen it explicitly so the
 * helper doesn't accept arbitrary truthy values for an unset var.
 */
function readCounterEnv(env: unknown) {
  if (!env || typeof env !== 'object') return {};
  const url = (env as Record<string, unknown>).LUMIBASE_REDIS_URL;
  return typeof url === 'string' && url.length > 0
    ? { LUMIBASE_REDIS_URL: url }
    : {};
}

/**
 * Materialise a mutable copy of the "Standard" preset.
 *
 * `STANDARD_LOCKOUT_POLICY` is `Object.freeze`d (single source of
 * truth for the codec) and its `notifyChannels` array is
 * `readonly NotificationChannel[]`. The hooks accept a
 * {@link LockoutPolicy} whose `notifyChannels` is a mutable array, so
 * the readonly-vs-mutable mismatch needs an explicit clone of the
 * channels array. Spreading the preset alone preserves the readonly
 * marker on the resulting type, hence this helper.
 */
function freshStandardPolicy() {
  return {
    ...STANDARD_LOCKOUT_POLICY,
    notifyChannels: [...STANDARD_LOCKOUT_POLICY.notifyChannels],
  };
}

// Profile Endpoint
authRouter.get('/me', async (c) => {
  const auth = c.get('auth');
  const siteId = c.get('siteId');

  return c.json({
    data: {
      logtoId: auth.externalId ?? auth.userId ?? 'anon', // Alias for backward compatibility
      userId: auth.userId,
      externalId: auth.externalId,
      email: auth.email,
      roles: auth.roles ?? [],
      isFrontendUser: auth.isFrontendUser ?? false,
      siteId,
      permissions: null,
    },
  });
});

// Preference reads/writes live on `meRouter` (`GET/PATCH /api/v1/me/preferences`
// above) — the save-default-preference `saveAction` key is validated there via
// UserPreferencesSchema, alongside keybindings/language/theme.
