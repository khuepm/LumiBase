import { createOrganizationApi } from './organization-api';
import { createLumiClient, legacyRest, LumiError } from '@lumibase/sdk';
import { getAdminBase } from '@/lib/admin-base';
import { getApiBaseUrl } from '@/lib/api-base';
import {
  clearTokens,
  readRefresh,
  readToken,
  writeRefresh,
  writeToken,
} from '@/lib/token-store';

/**
 * Studio API client. The base URL is resolved by `getApiBaseUrl()`:
 * same-origin in dev (Vite proxy) and Docker, or the absolute CMS origin
 * (`VITE_API_URL`) when the Studio is deployed standalone (Cloudflare
 * Pages). Token + site come from localStorage in the browser; in the desktop
 * shell tokens are kept in the OS keychain (see `lib/token-store.ts`).
 */

const STORAGE_KEY = {
  site: 'lumibase.dev.site',
};

const DEFAULT_DEV_SITE = '__default__';
let sessionGeneration = 0;
/** Non-secret cache scope, stable across silent token rotation. */
export const getSessionGeneration = () => sessionGeneration;

export function getActiveSite(): string {
  return localStorage.getItem(STORAGE_KEY.site) || DEFAULT_DEV_SITE;
}

/** Fired on `window` when this tab changes the active site (other tabs get a `storage` event). */
export const ACTIVE_SITE_EVENT = 'lumibase:active-site';
export const ACTIVE_SITE_STORAGE_KEY = STORAGE_KEY.site;

export function setActiveSite(siteId: string): void {
  const previous = localStorage.getItem(STORAGE_KEY.site);
  localStorage.setItem(STORAGE_KEY.site, siteId);
  if (previous !== siteId && typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
    try {
      window.dispatchEvent(new CustomEvent(ACTIVE_SITE_EVENT, { detail: { siteId } }));
    } catch { /* environments without CustomEvent */ }
  }
}

/**
 * Subscribe to active-site changes: this tab's `setActiveSite` and another
 * tab's (a `storage` event). For `useSyncExternalStore` with `getActiveSite`.
 */
export function subscribeActiveSite(notify: () => void): () => void {
  if (typeof window === 'undefined') return () => undefined;
  const onStorage = (e: StorageEvent) => {
    if (e.key === null || e.key === STORAGE_KEY.site) notify();
  };
  window.addEventListener(ACTIVE_SITE_EVENT, notify);
  window.addEventListener('storage', onStorage);
  return () => {
    window.removeEventListener(ACTIVE_SITE_EVENT, notify);
    window.removeEventListener('storage', onStorage);
  };
}

/** Routing hint only. The server still verifies the refresh token and its site.
 * A Studio access token can visit another owned site while its refresh family
 * remains bound to the site where the session was issued.
 */
export function getSessionSite(): string {
  return tokenSiteId() ?? getActiveSite();
}

/** The `siteId` claim of the access token, or null for an opaque/absent token. */
function tokenSiteId(): string | null {
  try {
    const part = getActiveToken().split('.')[1];
    if (!part) return null;
    const payload: unknown = JSON.parse(atob(part.replace(/-/g, '+').replace(/_/g, '/')));
    const siteId = payload && typeof payload === 'object' ? (payload as { siteId?: unknown }).siteId : undefined;
    if (typeof siteId === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(siteId)) return siteId;
  } catch { /* Opaque external tokens retain the existing active-site routing. */ }
  return null;
}

export function getActiveToken(): string {
  return readToken();
}

export function setActiveToken(token: string): void {
  sessionGeneration++;
  writeToken(token);
  cached = null;
}

export function getActiveRefreshToken(): string {
  return readRefresh();
}

export function setActiveRefreshToken(token: string): void {
  writeRefresh(token);
  cached = null;
}

export function clearActiveToken(): void {
  sessionGeneration++;
  clearTokens();
  cached = null;
}

/**
 * Revoke the session server-side (best-effort) and clear local tokens.
 * The refresh token travels in the body (CSRF-exempt); the same-origin
 * cookie is cleared by the endpoint. Always resolves — a network error
 * must not block the local logout.
 */
export async function logout(): Promise<void> {
  const refreshToken = getActiveRefreshToken();
  try {
    await fetch(`${getApiBaseUrl()}/api/v1/auth/logout`, {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Lumi-Site': getSessionSite(),
        'X-LumiBase-Refresh': '1',
      },
      body: JSON.stringify(refreshToken ? { refreshToken } : {}),
    });
  } catch {
    /* best-effort; clear locally regardless */
  }
  clearActiveToken();
}

export function hasActiveToken(): boolean {
  return getActiveToken().length > 0;
}

/**
 * Set once we have kicked off a redirect to the login screen so a burst of
 * parallel requests all 401-ing at the same time (e.g. the dashboard firing
 * collections + roles + flows together) only triggers a single navigation.
 * Reset implicitly by the full page load the redirect performs.
 */
let unauthorizedRedirectInFlight = false;

/**
 * Global `401 Unauthorized` handler. A stale/expired token in localStorage
 * is otherwise treated as "logged in" by the gate, letting the shell mount
 * and every API call 401 with a misleading "Failed to load…" message. On the
 * first 401 we clear the token and send the operator to the admin login page,
 * derived from the current URL's `/{adminPath}` prefix (the Zustand setup
 * store may be empty after a reload, so we do NOT rely on it here).
 */
export function handleUnauthorized(): void {
  if (typeof window === 'undefined') return;
  if (unauthorizedRedirectInFlight) return;

  // No token means nothing stale to clear: the auth gate is already showing
  // the login screen, and anonymous requests made before sign-in (the UI
  // translations, for one) legitimately answer 401. Redirecting here is how a
  // Studio served at the root reloaded itself forever — `/` → 401 → assign('/')
  // → 401 … until the API limiter answered 429 (B99).
  if (!hasActiveToken()) return;

  const { pathname } = window.location;
  // Already on a login/recovery page → clearing + redirecting would loop.
  const adminBase = getAdminBase(pathname);
  const rest = adminBase ? pathname.slice(adminBase.length) : pathname;
  if (['/login', '/recovery', '/accept-invite', '/reset-password'].some((p) => rest.startsWith(p))) {
    clearActiveToken();
    return;
  }

  unauthorizedRedirectInFlight = true;
  clearActiveToken();
  // On `/` this is a reload, and that is fine: the token is gone, so the
  // reloaded page's anonymous 401s stop at the early return above.
  // An intent link (#759) keeps its target across the forced re-login.
  const intentNext = /^\/intent\/(open|create|edit)\/?$/.test(rest)
    ? `?next=${encodeURIComponent(`${rest}${window.location.search ?? ''}`)}`
    : '';
  window.location.assign(adminBase ? `${adminBase}/login${intentNext}` : '/');
}

export type TfaRequiredReason = 'enrollment_required' | 'verification_required';

/**
 * The `reason` of a `403 TFA_REQUIRED` body (#987), or null for any other
 * response. An older server sends the code without a reason; that is read as
 * `enrollment_required`, the case the Security page can resolve.
 */
export function tfaRequiredReason(body: unknown): TfaRequiredReason | null {
  if (!body || typeof body !== 'object') return null;
  const errors = (body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return null;
  for (const entry of errors) {
    if (!entry || typeof entry !== 'object' || (entry as { code?: unknown }).code !== 'TFA_REQUIRED') continue;
    const reason = (entry as { details?: { reason?: unknown } }).details?.reason;
    return reason === 'verification_required' ? 'verification_required' : 'enrollment_required';
  }
  return null;
}

let tfaRedirectInFlight = false;
let tfaRedirectHolds = 0;

/**
 * Suspend the automatic `TFA_REQUIRED` redirect (#1048) while something the
 * user cannot get back is on screen: the one-time recovery codes after
 * enrolling a factor, or the enrolment itself. Returns the release function;
 * calling it twice is harmless. A user-initiated {@link signInAgainWithTfa}
 * is not affected.
 */
export function holdTfaRedirect(): () => void {
  tfaRedirectHolds++;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    tfaRedirectHolds--;
  };
}

/**
 * Sign this session out and go to the login page in `?tfa=verify` mode, so the
 * next session uses the second factor. Used by the automatic redirect and by
 * the "sign in again with 2FA" buttons on Settings → Security.
 */
export async function signInAgainWithTfa(): Promise<void> {
  if (typeof window === 'undefined') return;
  const adminBase = getAdminBase(window.location.pathname);
  await logout();
  window.location.assign(adminBase ? `${adminBase}/login?tfa=verify` : '/?tfa=verify');
}

/**
 * Global `403 TFA_REQUIRED` handler (#987). A policy with `enforceTfa` now
 * refuses every route for a session without a verified second factor, so
 * without this each screen would show its own "Failed to load…" error.
 *   - `enrollment_required`: send the user to Settings → Security, where the
 *     enrolment endpoints stay open, with a banner saying why.
 *   - `verification_required`: the user has a factor but this session did not
 *     use it (it predates enrolment). Sign in again, with the factor.
 */
export function handleTfaRequired(reason: TfaRequiredReason): void {
  if (typeof window === 'undefined' || tfaRedirectInFlight || tfaRedirectHolds > 0) return;
  const { pathname } = window.location;
  const adminBase = getAdminBase(pathname);
  const rest = adminBase ? pathname.slice(adminBase.length) : pathname;
  if (reason === 'verification_required') {
    if (rest.startsWith('/login')) return;
    tfaRedirectInFlight = true;
    clearActiveToken();
    window.location.assign(adminBase ? `${adminBase}/login?tfa=verify` : '/?tfa=verify');
    return;
  }
  if (rest.startsWith('/settings/security')) return;
  tfaRedirectInFlight = true;
  window.location.assign(`${adminBase}/settings/security?tfa=required`);
}

async function inspectTfaRequired(response: Response, sentAuthorization: string | null): Promise<void> {
  if (response.status !== 403) return;
  // Answered for a token this tab no longer uses — e.g. a request sent just
  // before enrolment swapped in a TFA-verified pair (#1048). The current
  // session is not the one that was refused, so there is nothing to redirect.
  if (sentAuthorization && sentAuthorization !== `Bearer ${getActiveToken()}`) return;
  try {
    const reason = tfaRequiredReason(await response.clone().json());
    if (reason) handleTfaRequired(reason);
  } catch {
    // Not JSON: not ours to handle.
  }
}

/**
 * Whether a response body is the `403 APP_ACCESS_DENIED` that
 * `withStudioAccess` (apps/cms/src/middleware/studio-access.ts) sends when the
 * signed-in account may use the API but not Studio (no policy grants
 * `appAccess`, or a frontend-audience session).
 */
export function isAppAccessDenied(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const errors = (body as { errors?: unknown }).errors;
  return Array.isArray(errors) && errors.some(
    (entry) => !!entry && typeof entry === 'object' && (entry as { code?: unknown }).code === 'APP_ACCESS_DENIED',
  );
}

let appAccessRedirectInFlight = false;

/**
 * Global `403 APP_ACCESS_DENIED` handler (QA 2026-12-19 AZ-03). Sign-in is
 * shared with the API, so an account without Studio access gets a session,
 * and every Studio request is then refused: without this the shell rendered
 * with an error on every panel. Send the user once to `/no-access`, which
 * says why and offers to sign out. The session is kept: the page signs out.
 */
export function handleAppAccessDenied(): void {
  if (typeof window === 'undefined' || appAccessRedirectInFlight) return;
  const { pathname } = window.location;
  const adminBase = getAdminBase(pathname);
  const rest = adminBase ? pathname.slice(adminBase.length) : pathname;
  if (rest.startsWith('/no-access') || isPublicPath(rest)) return;
  appAccessRedirectInFlight = true;
  window.location.assign(`${adminBase}/no-access`);
}

async function inspectAppAccessDenied(response: Response, sentAuthorization: string | null): Promise<void> {
  if (response.status !== 403) return;
  // A refusal for a token this tab no longer uses is not about this session.
  if (!sentAuthorization || sentAuthorization !== `Bearer ${getActiveToken()}`) return;
  try {
    if (isAppAccessDenied(await response.clone().json())) handleAppAccessDenied();
  } catch {
    // Not JSON: not ours to handle.
  }
}

/**
 * Whether a response body is the `404 TENANT_NOT_FOUND` that `withTenantExists`
 * (apps/cms/src/middleware/tenant-exists.ts) sends when `X-Lumi-Site` names no
 * site on this instance (#1044).
 */
export function isTenantNotFound(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const errors = (body as { errors?: unknown }).errors;
  return Array.isArray(errors) && errors.some(
    (entry) => !!entry && typeof entry === 'object' && (entry as { code?: unknown }).code === 'TENANT_NOT_FOUND',
  );
}

/** Pages that work without a session and must never be navigated away from. */
function isPublicPath(rest: string): boolean {
  return ['/setup', '/login', '/recovery', '/accept-invite', '/reset-password'].some((p) => rest === p || rest.startsWith(`${p}/`));
}

let tenantRecoveryInFlight = false;

/**
 * Global `404 TENANT_NOT_FOUND` handler (#1044). The site id this browser sends
 * comes from the token's `siteId`, else `localStorage['lumibase.dev.site']`,
 * else `__default__`. One left over from an earlier session or database makes
 * every tenant request 404 with nothing on screen to explain it.
 *
 *   - A stored site id equal to the unknown one is cleared, so the next request
 *     falls back to the default site.
 *   - A token bound to the unknown site is cleared with its refresh token: that
 *     session cannot work on this instance.
 *
 * Then the page is reloaded (site cleared) or sent to the login (session
 * cleared), once. Setup, login and recovery pages are left alone: they carry
 * on with the default site. When nothing stale was found (the default site
 * itself is unknown) the handler does nothing, so a reload can never loop.
 */
export function handleTenantNotFound(requestedSite: string): void {
  if (typeof window === 'undefined' || tenantRecoveryInFlight || !requestedSite) return;

  let siteCleared = false;
  try {
    if (localStorage.getItem(STORAGE_KEY.site) === requestedSite) {
      localStorage.removeItem(STORAGE_KEY.site);
      siteCleared = true;
    }
  } catch { /* Storage unavailable: nothing persisted to clear. */ }

  const signedOut = tokenSiteId() === requestedSite;
  if (signedOut) clearActiveToken();
  if (!siteCleared && !signedOut) return;
  cached = null;

  const { pathname, search } = window.location;
  const adminBase = getAdminBase(pathname);
  const rest = adminBase ? pathname.slice(adminBase.length) : pathname;
  if (isPublicPath(rest)) return;

  tenantRecoveryInFlight = true;
  window.location.assign(signedOut ? (adminBase ? `${adminBase}/login` : '/') : `${pathname}${search ?? ''}`);
}

async function inspectTenantNotFound(response: Response, site: string | null): Promise<void> {
  if (response.status !== 404 || !site) return;
  try {
    if (isTenantNotFound(await response.clone().json())) handleTenantNotFound(site);
  } catch {
    // Not JSON: an ordinary route 404, not ours to handle.
  }
}

function createApiClient(token: string, site: string) {
  return createLumiClient({
    url: getApiBaseUrl(),
    token,
    refreshToken: getActiveRefreshToken(),
    siteId: site,
    fetcher: (input, init) => {
      const headers = new Headers(init?.headers);
      const url = typeof input === 'object' && 'url' in input ? input.url : String(input);
      const path = url.slice(getApiBaseUrl().length).split('?')[0] ?? '';
      if (path === '/api/v1/orgs' || path.startsWith('/api/v1/orgs/')) headers.delete('X-Lumi-Site');
      if (path === '/api/v1/auth/refresh') headers.set('X-Lumi-Site', getSessionSite());
      const sentAuthorization = headers.get('Authorization');
      return fetch(input, { ...init, headers }).then(async (response) => {
        await inspectTfaRequired(response, sentAuthorization);
        await inspectAppAccessDenied(response, sentAuthorization);
        await inspectTenantNotFound(response, headers.get('X-Lumi-Site'));
        return response;
      });
    },
    headers: { 'X-Lumi-Client': 'studio' },
    // Persist the rotated pair so a page reload keeps the renewed session.
    onTokensRefreshed: ({ token: next, refreshToken }) => {
      writeToken(next);
      writeRefresh(refreshToken);
      // Reflect the live token in the cache key so getApiClient() doesn't
      // rebuild a client around the now-stale token on the next call.
      if (cached) cached.token = next;
    },
    // Fires only after a refresh attempt has also failed.
    onUnauthorized: handleUnauthorized,
  }).with((client) => ({ ...legacyRest()(client), orgs: createOrganizationApi(client) }));
}

export type StudioApiClient = ReturnType<typeof createApiClient>;

let cached: { client: StudioApiClient; site: string; token: string } | null = null;

export function getApiClient(): StudioApiClient {
  const site = getActiveSite();
  const token = getActiveToken();
  if (!cached || cached.site !== site || cached.token !== token) {
    cached = {
      site,
      token,
      client: createApiClient(token, site),
    };
  }
  return cached.client;
}

/**
 * `fetch` for a CMS endpoint, sent through the shared Studio client so it gets
 * what every other Studio request gets: the API base URL, the Bearer token,
 * `X-Lumi-Site`, `X-Lumi-Client: studio`, and — the reason it exists — a silent
 * token refresh and one retry on 401 (signing out only when the refresh fails
 * too). Pages that called `fetch` with `getActiveToken()` themselves showed
 * "… failed: 401" as soon as the short-lived access token expired, while the
 * rest of Studio carried on.
 *
 * Unlike `rawFetch` it never throws on an HTTP status: an error response is
 * handed back as a `Response` carrying the server's `{ errors }` envelope, so
 * callers keep their `res.ok` / `res.status` branches.
 *
 * `path` is `/api/v1/…`; an absolute URL on the API base is accepted too.
 */
export async function studioFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const base = getApiBaseUrl();
  const relative = base && path.startsWith(base) ? path.slice(base.length) : path;
  try {
    return await getApiClient().rawFetch(relative, init);
  } catch (err) {
    if (!(err instanceof LumiError)) throw err;
    return new Response(JSON.stringify(err.body), {
      status: err.status,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
