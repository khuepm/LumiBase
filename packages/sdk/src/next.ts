/**
 * `@lumibase/sdk/next` — Next.js (App Router) helpers.
 *
 * The session lives in ONE httpOnly cookie on your app's domain (JSON: the
 * access token, the refresh token and the user), so client JavaScript never
 * sees the refresh token.
 *
 * - {@link createServerAuthClient}: the auth client over that cookie, for
 *   server actions and route handlers (where cookies can be written).
 * - {@link createAuthMiddleware}: `middleware.ts` / `proxy.ts`. Refreshes an
 *   expiring session (once per refresh token, even when the browser fires
 *   parallel requests), optionally verifies it against the JWKS, and
 *   redirects signed-out visitors away from protected paths.
 * - {@link getUser}: for server components (which cannot write cookies, so it
 *   never refreshes — the middleware already did).
 *
 * The refresh de-duplication is per server instance. Refresh tokens are
 * single-use, so keep the middleware `matcher` to page requests (skip
 * `_next/static`, images, prefetches) and let the margin do the rest.
 */

import { NextResponse, type NextRequest } from "next/server";

import { createAuthClient, type AuthClientOptions, type Session } from "./auth/client";
import { tryDecodeClaims } from "./auth/encoding";
import { trimTrailingSlashes } from "./trim-slashes";
import type { AuthStorage } from "./auth/storage";
import { TokenVerificationError, verifyAccessToken, type AccessTokenClaims, type VerifyAccessTokenOptions } from "./auth/verify";

export const DEFAULT_SESSION_COOKIE = "lumibase-session";

/** What `cookies()` (from `next/headers`) and `request.cookies` both offer. */
export interface CookieStoreLike {
  get(name: string): { value: string } | undefined;
  set?(name: string, value: string, options?: Record<string, unknown>): unknown;
  delete?(name: string): unknown;
}

export interface SessionCookieOptions {
  /** Cookie name. Default `lumibase-session`. */
  cookieName?: string;
  /** `Secure` attribute. Default: on, except when `NODE_ENV` is `development`. */
  secure?: boolean;
  /** Cookie lifetime when the session does not say. Default 30 days. */
  maxAgeSeconds?: number;
}

interface StoredRecord {
  v: 1;
  session: Session;
  skewMs: number;
}

function defaultSecure(): boolean {
  const env = typeof process !== "undefined" ? process.env?.NODE_ENV : undefined;
  return env !== "development";
}

function cookieAttributes(value: string | null, options: SessionCookieOptions) {
  let maxAge = options.maxAgeSeconds ?? 30 * 24 * 3600;
  if (value) {
    try {
      const at = Date.parse((JSON.parse(value) as StoredRecord).session.refreshTokenExpiresAt ?? "");
      if (Number.isFinite(at)) maxAge = Math.max(0, Math.floor((at - Date.now()) / 1000));
    } catch {
      /* keep the default */
    }
  }
  return { httpOnly: true, secure: options.secure ?? defaultSecure(), sameSite: "lax" as const, path: "/", maxAge };
}

function readRecord(raw: string | undefined): StoredRecord | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as StoredRecord;
    return parsed?.v === 1 && parsed.session?.accessToken && parsed.session.refreshToken ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * {@link AuthStorage} over a Next.js cookie store. Writes need a writable
 * store (server action, route handler); in a server component they are
 * silently skipped.
 */
export function cookieStorage(store: CookieStoreLike, options: SessionCookieOptions = {}): AuthStorage {
  const write = (name: string, value: string | null) => {
    try {
      if (value === null) store.delete?.(name);
      else store.set?.(name, value, cookieAttributes(value, options));
    } catch {
      /* read-only store (server component) */
    }
  };
  return {
    getItem: (key) => store.get(key)?.value ?? null,
    setItem: (key, value) => write(key, value),
    removeItem: (key) => write(key, null),
  };
}

export type ServerAuthClientOptions = Omit<AuthClientOptions, "storage" | "storageKey" | "autoRefresh" | "crossTab"> &
  SessionCookieOptions & {
    /** `await cookies()` from `next/headers`. */
    cookies: CookieStoreLike;
  };

/** The auth client backed by the session cookie. One per request. */
export function createServerAuthClient(options: ServerAuthClientOptions) {
  const { cookies, cookieName, secure, maxAgeSeconds, ...rest } = options;
  return createAuthClient({
    ...rest,
    storage: cookieStorage(cookies, { secure, maxAgeSeconds }),
    storageKey: cookieName ?? DEFAULT_SESSION_COOKIE,
    autoRefresh: false,
    crossTab: false,
  });
}

// ── middleware ──

type RefreshOutcome = { ok: true; record: StoredRecord } | { ok: false; revoked: boolean };

/** Refreshes in flight or just finished, by refresh token: parallel requests share one. */
const recentRefreshes = new Map<string, { at: number; result: Promise<RefreshOutcome> }>();
const REFRESH_REUSE_MS = 30_000;
const MAX_TRACKED_REFRESHES = 1000;

function sweep(now: number) {
  for (const [key, entry] of recentRefreshes) {
    if (now - entry.at > REFRESH_REUSE_MS || recentRefreshes.size > MAX_TRACKED_REFRESHES) recentRefreshes.delete(key);
  }
}

async function refreshOnce(
  options: { url: string; siteId: string; fetcher?: typeof fetch },
  record: StoredRecord,
): Promise<RefreshOutcome> {
  const now = Date.now();
  sweep(now);
  const key = record.session.refreshToken;
  const known = recentRefreshes.get(key);
  if (known) return known.result;
  const result = (async (): Promise<RefreshOutcome> => {
    try {
      const fetcher = options.fetcher ?? globalThis.fetch;
      const res = await fetcher(`${trimTrailingSlashes(options.url)}/api/v1/auth/refresh`, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json", "x-lumi-site": options.siteId },
        body: JSON.stringify({ refreshToken: key }),
      });
      if (!res.ok) return { ok: false, revoked: res.status === 401 || res.status === 403 };
      const data = ((await res.json()) as { data?: { token?: string; refreshToken?: string; refreshTokenExpiresAt?: string } }).data;
      if (!data?.token || !data.refreshToken) return { ok: false, revoked: false };
      const claims = tryDecodeClaims(data.token);
      const skewMs = typeof claims?.iat === "number" ? claims.iat * 1000 - Date.now() : record.skewMs;
      return {
        ok: true,
        record: {
          v: 1,
          skewMs: Math.abs(skewMs) < 2000 ? 0 : skewMs,
          session: {
            accessToken: data.token,
            refreshToken: data.refreshToken,
            refreshTokenExpiresAt: data.refreshTokenExpiresAt ?? null,
            expiresAt: typeof claims?.exp === "number" ? claims.exp : null,
            user: record.session.user,
          },
        },
      };
    } catch {
      return { ok: false, revoked: false };
    }
  })();
  recentRefreshes.set(key, { at: now, result });
  return result;
}

export interface AuthMiddlewareOptions extends SessionCookieOptions {
  url: string;
  siteId: string;
  /** Refresh this many seconds before expiry. Default 60. */
  refreshMarginSeconds?: number;
  /**
   * Verify the access token against the JWKS on every request (needs ES256
   * signing on the CMS). Without it the token is only checked for expiry
   * here, and the CMS verifies it on use.
   */
  verify?: Pick<VerifyAccessTokenOptions, "issuer" | "audience" | "jwksUrl" | "algorithms" | "clockSkewSeconds">;
  /** Paths that need a session. Default: none (the middleware only keeps sessions fresh). */
  isProtected?: (request: NextRequest) => boolean;
  /** Where signed-out visitors of a protected path go. Default `/sign-in`. `?next=` carries the path. */
  signInPath?: string;
  fetcher?: typeof fetch;
}

/**
 * `export default createAuthMiddleware({ url, siteId, isProtected: (r) => r.nextUrl.pathname.startsWith("/account") })`
 */
export function createAuthMiddleware(options: AuthMiddlewareOptions) {
  const cookieName = options.cookieName ?? DEFAULT_SESSION_COOKIE;
  const marginMs = (options.refreshMarginSeconds ?? 60) * 1000;

  return async function lumibaseAuthMiddleware(request: NextRequest): Promise<NextResponse> {
    let record = readRecord(request.cookies.get(cookieName)?.value);
    let changed: "set" | "delete" | null = record === null && request.cookies.get(cookieName) ? "delete" : null;

    if (record) {
      const serverNow = Date.now() + (record.skewMs ?? 0);
      const expiring = record.session.expiresAt !== null && serverNow >= record.session.expiresAt * 1000 - marginMs;
      if (expiring) {
        const outcome = await refreshOnce(options, record);
        if (outcome.ok) {
          record = outcome.record;
          changed = "set";
        } else if (outcome.revoked || (record.session.expiresAt !== null && serverNow >= record.session.expiresAt * 1000)) {
          // Refused, or the CMS is unreachable and the token is already dead.
          record = null;
          changed = "delete";
        }
      }
    }

    let signedIn = record !== null;
    if (record && options.verify) {
      try {
        await verifyAccessToken(record.session.accessToken, { ...options.verify, fetcher: options.fetcher });
      } catch (err) {
        signedIn = false;
        // Only a token the verifier rejected ends the session. A JWKS that cannot
        // be reached (or a verifier misconfiguration) says nothing about the
        // token: keep the cookie, and let protected paths fail closed below.
        const code = err instanceof TokenVerificationError ? err.code : "JWKS_UNAVAILABLE";
        if (code !== "JWKS_UNAVAILABLE" && code !== "VERIFIER_MISCONFIGURED") {
          record = null;
          changed = "delete";
        }
      }
    }

    if (!signedIn && options.isProtected?.(request)) {
      const target = request.nextUrl.clone();
      target.pathname = options.signInPath ?? "/sign-in";
      target.search = "";
      target.searchParams.set("next", request.nextUrl.pathname + request.nextUrl.search);
      const redirect = NextResponse.redirect(target);
      if (changed === "delete") redirect.cookies.delete(cookieName);
      // A refresh already rotated the token: the browser must get the new one.
      else if (changed === "set" && record) redirect.cookies.set(cookieName, JSON.stringify(record), cookieAttributes(JSON.stringify(record), options));
      return redirect;
    }

    if (changed === null) return NextResponse.next();
    const value = changed === "set" && record ? JSON.stringify(record) : null;
    // Hand the new cookie to this request's server components too, not only the browser.
    if (value) request.cookies.set(cookieName, value);
    else request.cookies.delete(cookieName);
    const response = NextResponse.next({ request: { headers: request.headers } });
    if (value) response.cookies.set(cookieName, value, cookieAttributes(value, options));
    else response.cookies.delete(cookieName);
    return response;
  };
}

/**
 * The `?next=` path the middleware adds to the sign-in URL, safe to redirect
 * to after sign-in: a path on this app, or `fallback`. Refuses absolute and
 * protocol-relative URLs (`https://…`, `//…`, `/\\…`), so a crafted sign-in
 * link cannot send the user to another site (open redirect).
 *
 * `redirect(safeNextPath(form.get("next"), "/account"))`
 */
export function safeNextPath(value: unknown, fallback = "/"): string {
  if (typeof value !== "string" || !value.startsWith("/") || /[\\\u0000-\u001f]/.test(value)) return fallback;
  try {
    const base = "http://next.invalid";
    const url = new URL(value, base);
    return url.origin === base ? url.pathname + url.search + url.hash : fallback;
  } catch {
    return fallback;
  }
}

// ── server components ──

export interface ServerUser {
  id: string;
  email: string | null;
  roles: string[];
  siteId: string | null;
  /** Verified token claims (with `verify`), else what `GET /api/v1/auth/me` answered. */
  claims: Record<string, unknown>;
}

export interface GetUserOptions extends Pick<SessionCookieOptions, "cookieName"> {
  url: string;
  siteId: string;
  /** Verify locally against the JWKS (ES256 deployments). Without it the CMS is asked (`/api/v1/auth/me`). */
  verify?: Pick<VerifyAccessTokenOptions, "issuer" | "audience" | "jwksUrl" | "algorithms" | "clockSkewSeconds">;
  /** Defaults to `await cookies()` from `next/headers`. */
  cookies?: CookieStoreLike;
  fetcher?: typeof fetch;
}

/** The signed-in user for a server component, or `null`. Never refreshes. */
export async function getUser(options: GetUserOptions): Promise<ServerUser | null> {
  const store = options.cookies ?? (await (await import("next/headers")).cookies());
  const record = readRecord(store.get(options.cookieName ?? DEFAULT_SESSION_COOKIE)?.value);
  if (!record) return null;
  const token = record.session.accessToken;
  if (options.verify) {
    try {
      const claims: AccessTokenClaims = await verifyAccessToken(token, { ...options.verify, fetcher: options.fetcher });
      const id = claims.userId ?? claims.sub;
      if (typeof id !== "string") return null;
      return { id, email: claims.email ?? null, roles: claims.roles ?? [], siteId: claims.siteId ?? null, claims };
    } catch {
      return null;
    }
  }
  try {
    const fetcher = options.fetcher ?? globalThis.fetch;
    const res = await fetcher(`${trimTrailingSlashes(options.url)}/api/v1/auth/me`, {
      headers: { authorization: `Bearer ${token}`, accept: "application/json", "x-lumi-site": options.siteId },
      cache: "no-store",
    });
    if (!res.ok) return null;
    const me = ((await res.json()) as { data?: Record<string, unknown> }).data;
    if (!me || typeof me.userId !== "string") return null;
    return {
      id: me.userId,
      email: typeof me.email === "string" ? me.email : null,
      roles: Array.isArray(me.roles) ? (me.roles as string[]) : [],
      siteId: typeof me.siteId === "string" ? me.siteId : null,
      claims: me,
    };
  } catch {
    return null;
  }
}
