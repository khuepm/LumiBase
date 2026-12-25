import { admitsAgentScopedRequest } from '../services/agent-scoped-credential';
import { isOrganizationPath, isMcpPath } from '../services/organization-access';
import type { MiddlewareHandler } from 'hono';
import { eq } from 'drizzle-orm';
import { users } from '@lumibase/database';
import type { AppEnv, AuthPrincipal } from '../env';
import { PermissionService, type PermissionBundle } from '../services/permission-service';
import { isFrontendAudience } from '../services/auth/token-audience';
import { getRequestContext, mergeRequestContext } from './request-context';
import { isSocialAuthPublicPath } from '../modules/social-auth/paths';

const STUDIO_CLIENT_HEADER = 'x-lumi-client';
const STUDIO_CLIENT_VALUE = 'studio';

// Public, self-authenticating auth routes — never gated by the Studio
// access wall. They carry their own credential and are used by the
// frontend (subscriber) realm as well as staff login.
const PUBLIC_AUTH_PATHS = new Set([
  '/api/v1/auth/login',
  '/api/v1/auth/register',
  '/api/v1/auth/verify-email',
  '/api/v1/auth/resend-verification',
  '/api/v1/auth/forgot-password',
  '/api/v1/auth/reset-password',
  '/api/v1/auth/accept-invite',
  '/api/v1/auth/password-policy',
  '/api/v1/auth/refresh',
  '/api/v1/auth/logout',
  '/api/v1/auth/verify-totp',
  '/api/v1/auth/passkey/options',
  '/api/v1/auth/passkey/verify',
  // Frontend email codes and sign-in links (#145).
  '/api/v1/auth/email-otp/send',
  '/api/v1/auth/verify-email-otp',
  '/api/v1/auth/otp/request',
  '/api/v1/auth/otp/verify',
  '/api/v1/auth/magic-link/request',
  '/api/v1/auth/magic-link/verify',
  // Anonymous (guest) sign-up.
  '/api/v1/auth/anonymous',
]);

export const STUDIO_ACCESS_PATH_PREFIXES = [
  '/api/v1/access',
  '/api/v1/activitypub',
  '/api/v1/admin',
  '/api/v1/agent',
  '/api/v1/api-keys',
  '/api/v1/collections',
  '/api/v1/comments',
  // Studio home dashboard layout (#691) — Studio-only surface.
  '/api/v1/dashboard',
  '/api/v1/domains',
  '/api/v1/extensions',
  '/api/v1/forms',
  // Members admin (epic #672); the member-facing Portal is `/api/v1/portal`.
  '/api/v1/members',
  // Admin switch for the live OpenAPI document (#745). Prefix-matched on
  // `/openapi/…` only — `/api/v1/openapi.json` is NOT under it, so the
  // document itself stays reachable by the realms the site allows.
  '/api/v1/openapi',
  '/api/v1/pages',
  '/api/v1/permissions',
  '/api/v1/policies',
  '/api/v1/presets',
  // Staff notifications: approvals, incidents, runs.
  '/api/v1/push',
  '/api/v1/realtime',
  '/api/v1/relations',
  '/api/v1/roles',
  '/api/v1/settings',
  '/api/v1/teams',
  '/api/v1/translations',
  '/api/v1/typegen',
  '/api/v1/users',
  '/api/v1/webhooks',
];

/**
 * Enforce policy-level Studio access flags.
 *
 * Directus separates `app_access` from normal API permissions: a user can be
 * allowed to call APIs without being allowed into the Data Studio. LumiBase
 * mirrors that by gating both self-identified Studio clients and the
 * server-known Studio management API surface with `appAccess`. Regular
 * content API calls continue to rely on collection/action permissions.
 *
 * `enforceTfa` is different: it is a property of the *session*, not of the
 * client (#987). A policy that "requires a TFA-verified session before it can
 * be used" must hold on every route a session can reach — items, files,
 * flows, AI, MCP — not only on requests that announce themselves as Studio.
 * So requests outside the Studio surface still pass through
 * {@link enforceSessionTfa}; only the `appAccess` wall stays Studio-only.
 */
export const withStudioAccess = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  // Organization authorization is independent of a site appAccess bundle.
  if (isOrganizationPath(c.req.path)) return next();
  if (isMcpPath(c.req.path) && !c.get('siteId') && c.get('auth')?.apiKey?.scope === 'organization') return next();
  const studioClient = isStudioClientRequest(c.req.header(STUDIO_CLIENT_HEADER), c.req.header('user-agent'));
  if (!studioClient && !isStudioAccessPath(c.req.path)) {
    const denied = await enforceSessionTfa(c);
    return denied ?? next();
  }

  if (PUBLIC_AUTH_PATHS.has(c.req.path) || isSocialAuthPublicPath(c.req.path)) {
    return next();
  }

  const auth = c.get('auth');
  if (auth?.raw?.dev === true && auth.roles?.includes('admin')) {
    return next();
  }

  // Hard wall: a `frontend` (subscriber) session token can NEVER reach the
  // Studio management surface, regardless of any `appAccess` policy. This
  // is the audience guardrail from ADR-011 — defense-in-depth on top of
  // the `appAccess` bundle check below.
  if (isFrontendAudience(auth?.raw?.aud)) {
    return c.json(
      { errors: [{ code: 'APP_ACCESS_DENIED', message: 'This session is not allowed to use Studio.' }] },
      403,
    );
  }

  // Organization keys inherit the selected site's administrator bundle.
  if (auth?.apiKeyId && auth.apiKey?.scope === 'organization' && c.get('access')?.admin) return next();

  if (await admitsAgentScopedRequest(c)) return next();

  if (!auth?.userId) {
    return c.json(
      { errors: [{ code: 'APP_ACCESS_DENIED', message: 'Studio access requires a user principal.' }] },
      403,
    );
  }

  const bundle = await resolveAccessBundle(c, auth);

  if (!bundle.appAccess) {
    return c.json(
      { errors: [{ code: 'APP_ACCESS_DENIED', message: 'This account is not allowed to use Studio.' }] },
      403,
    );
  }

  if (bundle.tfaRequired) {
    const denied = await tfaDenial(c, auth, auth.userId);
    if (denied) return denied;
  }

  c.set('access', bundle);
  mergeRequestContext(c, { accessBundle: bundle });
  return next();
};

/**
 * `enforceTfa` outside the Studio surface (#987). Applies only to an
 * interactive user session: API keys are non-interactive credentials and
 * anonymous principals have no session, so both pass through unchanged, as
 * do the public auth routes that carry their own credential. Returns the 403
 * to send, or `null` to continue.
 */
async function enforceSessionTfa(c: Parameters<MiddlewareHandler<AppEnv>>[0]): Promise<Response | null> {
  if (PUBLIC_AUTH_PATHS.has(c.req.path) || isSocialAuthPublicPath(c.req.path)) return null;
  const auth = c.get('auth');
  if (!isUserSession(auth)) return null;
  if (auth.raw?.dev === true && auth.roles?.includes('admin')) return null;
  // Policies are site-scoped: with no site there is no policy to enforce.
  if (!c.get('siteId')) return null;

  const bundle = await resolveAccessBundle(c, auth);
  if (!bundle.tfaRequired) return null;
  return tfaDenial(c, auth, auth.userId);
}

/** An interactive user session: a user id, and neither an API key nor anonymous. */
function isUserSession(auth: AuthPrincipal | undefined): auth is AuthPrincipal & { userId: string } {
  if (!auth?.userId) return false;
  if (auth.type === 'anonymous' || auth.type === 'api_key') return false;
  return !auth.apiKeyId;
}

/**
 * The `enforceTfa` decision shared by the Studio wall and the session gate.
 * A user who must have 2FA but has none yet needs to reach the enrollment
 * endpoints, or `enforceTfa` is a lockout rather than a requirement (#735).
 * Only enrolling is let through — once a factor exists, the session must be
 * TFA-verified like everywhere else.
 */
async function tfaDenial(
  c: Parameters<MiddlewareHandler<AppEnv>>[0],
  auth: AuthPrincipal,
  userId: string,
): Promise<Response | null> {
  const user = await loadUserTfaState(c.get('db'), userId);
  if (!user.enrolled && isTfaEnrollmentRequest(c.req.method, c.req.path)) return null;
  // `reason` tells a client what to do (#987): enroll a factor, or sign in
  // again with the one it has.
  if (!user.enrolled) {
    return c.json(
      { errors: [{ code: 'TFA_REQUIRED', message: 'Two-factor authentication enrollment is required for this account.', details: { reason: 'enrollment_required' } }] },
      403,
    );
  }
  if (!isSessionTfaVerified(auth)) {
    return c.json(
      { errors: [{ code: 'TFA_REQUIRED', message: 'A two-factor verified session is required for this account.', details: { reason: 'verification_required' } }] },
      403,
    );
  }
  return null;
}

async function resolveAccessBundle(
  c: Parameters<MiddlewareHandler<AppEnv>>[0],
  auth: AuthPrincipal,
): Promise<PermissionBundle> {
  const existing = c.get('access');
  if (existing) return existing;

  const ctx = getRequestContext(c);
  if (ctx.accessBundle) {
    c.set('access', ctx.accessBundle);
    return ctx.accessBundle;
  }

  const bundle = await new PermissionService({
    db: c.get('db'),
    cache: c.get('runtime').cache,
    ctx: {
      userId: auth.userId ?? null,
      siteId: c.get('siteId'),
      roleId: auth.roleId ?? null,
      user: { id: auth.userId ?? null, email: auth.email ?? null, roles: auth.roles ?? [], ...(auth.raw ?? {}) },
      ip: c.get('ip') ?? null,
      headers: collectHeaders(c.req.raw.headers),
      apiKey: auth.apiKey ?? null,
    },
  }).bundle();

  c.set('access', bundle);
  mergeRequestContext(c, { accessBundle: bundle });
  return bundle;
}

declare module '../env' {
  interface Variables {
    /** Effective access bundle resolved by the Studio access gate. */
    access?: PermissionBundle;
  }
}

/**
 * `prefixes` exists only so tripwire tests can run this exact matcher against
 * a scratch list (decision-governance.wiring.test.ts); the middleware always
 * uses the default.
 */
export function isStudioAccessPath(path: string, prefixes: readonly string[] = STUDIO_ACCESS_PATH_PREFIXES): boolean {
  return prefixes.some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
}

function isStudioClientRequest(clientHeader: string | undefined, userAgent: string | undefined): boolean {
  if (clientHeader?.toLowerCase() === STUDIO_CLIENT_VALUE) return true;
  return !!userAgent?.toLowerCase().includes('lumibase-studio');
}

function collectHeaders(headers: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  headers.forEach((value, key) => {
    out[key.toLowerCase()] = value;
  });
  return out;
}

async function loadUserTfaState(db: AppEnv['Variables']['db'], userId: string): Promise<{ enrolled: boolean }> {
  const [row] = await db.select({ tfa: users.tfa }).from(users).where(eq(users.id, userId)).limit(1);
  return { enrolled: isTfaEnrolled(row?.tfa) };
}

/**
 * Endpoints an un-enrolled user may call under `enforceTfa`: read their own
 * second-factor status and enroll a first factor (TOTP or passkey). Exact
 * method + path pairs, so nothing else under `/me` slips through.
 */
const TFA_ENROLLMENT_REQUESTS = new Set([
  // Read-only boot calls, so the Studio can render its shell and route the
  // user to Settings → Security instead of failing every screen (#987).
  'GET /api/v1/permissions/me',
  'GET /api/v1/me/preferences',
  'GET /api/v1/me/admin-path',
  'GET /api/v1/me/tfa',
  'POST /api/v1/me/tfa/setup',
  'POST /api/v1/me/tfa/confirm',
  'GET /api/v1/me/passkeys',
  'POST /api/v1/me/passkeys/registration-options',
  'POST /api/v1/me/passkeys',
]);

export function isTfaEnrollmentRequest(method: string, path: string): boolean {
  return TFA_ENROLLMENT_REQUESTS.has(`${method.toUpperCase()} ${path.replace(/\/+$/, '')}`);
}

export function isTfaEnrolled(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const tfa = value as Record<string, unknown>;
  if (tfa.enabled === true || tfa.enrolled === true || tfa.verified === true) return true;
  return false;
}

export function isSessionTfaVerified(auth: AuthPrincipal): boolean {
  const raw = auth.raw ?? {};
  if (raw.tfaVerified === true || raw.mfa === true || raw.mfaVerified === true) return true;

  const amr = raw.amr;
  if (Array.isArray(amr) && amr.some((value) => ['mfa', 'otp', 'totp', 'webauthn'].includes(String(value)))) {
    return true;
  }

  const acr = raw.acr;
  return typeof acr === 'string' && acr.toLowerCase().includes('mfa');
}
