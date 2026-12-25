/**
 * `createAuthClient` — end-user authentication for apps built on LumiBase.
 *
 * Framework-free and isomorphic. It owns the session: signs in through every
 * method the CMS serves, keeps the session in a pluggable {@link AuthStorage},
 * refreshes it before it expires and on a 401, and keeps tabs in step.
 *
 * Refresh tokens rotate on every use and the CMS treats a second use of a
 * rotated token as theft (the whole session is revoked). So the client:
 *
 * - runs ONE refresh at a time per client (single-flight: concurrent callers
 *   share it), and per origin across tabs (Web Locks when available);
 * - re-reads the shared storage after taking the lock and adopts a session
 *   another tab already rotated instead of refreshing again;
 * - on a refused refresh, checks storage once more before signing out, so a
 *   lost race with another tab never ends the session;
 * - never lets a refresh that belonged to a previous session resurrect it
 *   (a sign-out during the refresh revokes the pair the refresh produced).
 *
 * Expiry is judged on the server's clock: the client learns its offset from
 * each fresh token's `iat`, so a device clock that is minutes off neither
 * refreshes in a loop nor sends expired tokens.
 *
 * Sign-in methods live under `auth.signIn.<method>`; a hosted-login
 * (OIDC + PKCE) method can be added there later without changing the rest.
 */

import type { AuthFlowStatus, AuthRealm, CurrentUser } from "../rest/auth";
import { bytesToBase64Url, tryDecodeClaims } from "./encoding";
import { AuthError } from "./errors";
import { defaultStorage, type AuthStorage } from "./storage";
import { trimTrailingSlashes } from "../trim-slashes";
import { defaultLock, openSyncChannel, type BroadcastChannelCtor, type LockFn, type SyncChannel, type SyncMessage } from "./sync";
import {
  browserWebAuthn,
  type PasskeyCreationOptionsJSON,
  type PasskeyCredentialJSON,
  type PasskeyRequestOptionsJSON,
  type WebAuthnAdapter,
} from "./webauthn";

// ── public types ─────────────────────────────────────────────────────────

export interface SessionUser {
  id: string;
  email: string;
  firstName: string | null;
  lastName: string | null;
  avatar: string | null;
  [key: string]: unknown;
}

export interface Session {
  /** Bearer token for API calls (a JWT). */
  accessToken: string;
  /** Rotates on every refresh; the previous one stops working at once. */
  refreshToken: string;
  /** Access-token expiry (`exp`, seconds since epoch, server clock), `null` if the token has none. */
  expiresAt: number | null;
  refreshTokenExpiresAt: string | null;
  /** The user as of sign-in. `auth.getUser()` asks the server. */
  user: SessionUser | null;
}

export type AuthChangeEvent = "INITIAL_SESSION" | "SIGNED_IN" | "SIGNED_OUT" | "TOKEN_REFRESHED" | "USER_UPDATED";

export type AuthStatus = "loading" | "signed_in" | "signed_out";

export interface AuthState {
  status: AuthStatus;
  session: Session | null;
}

export type SecondFactor = "totp" | "webauthn" | "email_otp" | (string & {});

/** The password (or other first factor) was right; a second factor is needed. */
export interface SignInChallenge {
  challengeToken: string;
  /** Seconds the challenge stays valid. */
  expiresIn: number;
  /** Factors this account may use with `auth.mfa.*`. */
  methods: SecondFactor[];
}

export type SignInResult = { status: "signed_in"; session: Session } | { status: "mfa_required"; challenge: SignInChallenge };

export interface SignUpInput {
  email: string;
  password: string;
  firstName?: string;
  lastName?: string;
}

export interface SocialStartInput {
  /** Provider id as enabled in Settings → Social login (`google`, `github`, `apple`, …). */
  provider: string;
  /** Where the CMS sends the browser back; must be in the provider's allow-list. */
  redirectUri: string;
  /** Navigate to the provider right away (browser only). Default `true` in a browser. */
  redirect?: boolean;
}

export interface Passkey {
  id: string;
  name?: string | null;
  [key: string]: unknown;
}

export interface TotpStatus {
  enabled: boolean;
  enrolledAt?: string | null;
  recoveryCodesRemaining: number;
  [key: string]: unknown;
}

export interface AuthClientOptions {
  /** CMS base URL, e.g. `https://cms.example.com`. */
  url: string;
  /** Site id, sent as `X-Lumi-Site`. */
  siteId: string;
  /** Session storage. Default: `localStorage` in a browser, memory elsewhere. */
  storage?: AuthStorage;
  /** Storage key. Default `lumibase.auth.<siteId>`. */
  storageKey?: string;
  /** Override fetch (polyfills, tests, a server's per-request fetch). */
  fetcher?: typeof fetch;
  /** Extra headers on every auth request. */
  headers?: Record<string, string>;
  /**
   * Which accounts sign-ins address on a site with its own identity pool.
   * Omitted: the server's default. Passwordless passkey sign-in always uses
   * `frontend` unless this says otherwise.
   */
  realm?: AuthRealm;
  /** Refresh this many seconds before the access token expires. Default 60. */
  refreshMarginSeconds?: number;
  /** Keep a timer that refreshes ahead of expiry. Default: on in a browser, off elsewhere. */
  autoRefresh?: boolean;
  /**
   * Sync sign-in, refresh and sign-out across tabs. Default: on in a browser,
   * off elsewhere. Node, Bun and Deno have a process-wide `BroadcastChannel`:
   * turning this on there puts every client of the site in the process on one
   * channel, so per-request clients would share one user's session.
   */
  crossTab?: boolean;
  /** Cross-tab lock. Default: Web Locks, else in-process. */
  lock?: LockFn;
  /** Passkey ceremonies. Default: `navigator.credentials` (browser only). */
  webauthn?: WebAuthnAdapter;
  /** @internal Tests: BroadcastChannel constructor, or `false` for the storage-event fallback. */
  broadcastChannel?: BroadcastChannelCtor | false;
  /** @internal Tests: current time in ms. */
  now?: () => number;
}

export type AuthChangeListener = (event: AuthChangeEvent, session: Session | null) => void;

// ── internals ────────────────────────────────────────────────────────────

interface Stored {
  v: 1;
  session: Session;
  /** Server clock minus local clock, in ms. */
  skewMs: number;
}

interface WireSession {
  token: string;
  refreshToken: string;
  refreshTokenExpiresAt?: string;
  user?: SessionUser;
}

const PKCE_SUFFIX = ".social";
/** Retry an authenticated call after a refresh only for these 401 codes, never for a wrong password or code. */
const SESSION_401_CODES = new Set(["UNAUTHENTICATED", "UNAUTHORIZED", "INVALID_SESSION", "SESSION_REVOKED"]);

function parseBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function randomToken(bytes = 32): string {
  const buf = new Uint8Array(bytes);
  crypto.getRandomValues(buf);
  return bytesToBase64Url(buf);
}

async function s256(verifier: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
  return bytesToBase64Url(digest);
}

function isWireSession(value: unknown): value is WireSession {
  const v = value as WireSession | null;
  return !!v && typeof v.token === "string" && v.token.length > 0 && typeof v.refreshToken === "string" && v.refreshToken.length > 0;
}

const REVOKE_TIMEOUT_MS = 5_000;

function sameSession(a: Session | null, b: Session | null): boolean {
  return (a?.refreshToken ?? null) === (b?.refreshToken ?? null) && (a?.accessToken ?? null) === (b?.accessToken ?? null);
}

/** Whose session this is, from the token itself (the `user` field may be missing). */
function subjectOf(s: Session | null): string | null {
  if (!s) return null;
  const claims = tryDecodeClaims(s.accessToken);
  const id = claims?.userId ?? claims?.sub ?? s.user?.id;
  return typeof id === "string" ? id : null;
}

/** What fetch accepts, spelled without DOM-only type names (the core compiles without `lib: ["DOM"]`). */
export type FetchInput = string | URL | Request;

interface BrowserGlobals {
  window?: unknown;
  document?: unknown;
  location?: { href: string; assign(url: string): void };
}

const browser = () => globalThis as BrowserGlobals;

function isBrowser(): boolean {
  return typeof browser().window !== "undefined" && typeof browser().document !== "undefined";
}

function currentHref(): string | undefined {
  return isBrowser() ? browser().location?.href : undefined;
}

// ── the client ───────────────────────────────────────────────────────────

export type AuthClient = ReturnType<typeof createAuthClient>;

export function createAuthClient(options: AuthClientOptions) {
  const base = trimTrailingSlashes(options.url);
  const baseOrigin = new URL(base).origin;
  const fetcher = options.fetcher ?? ((input: FetchInput, init?: RequestInit) => globalThis.fetch(input, init));
  const storage = options.storage ?? defaultStorage();
  const storageKey = options.storageKey ?? `lumibase.auth.${options.siteId}`;
  const pkceKey = `${storageKey}${PKCE_SUFFIX}`;
  const marginMs = Math.max(0, options.refreshMarginSeconds ?? 60) * 1000;
  const lock = options.lock ?? defaultLock;
  const webauthn = options.webauthn ?? browserWebAuthn;
  const now = options.now ?? Date.now;
  const instanceId = randomToken(9);
  const autoRefresh = options.autoRefresh ?? isBrowser();

  let session: Session | null = null;
  let skewMs = 0;
  let status: AuthStatus = "loading";
  let state: AuthState = { status, session };
  /** Bumped whenever the session is replaced or dropped by something other than its own refresh. */
  let epoch = 0;
  let refreshing: Promise<Session | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  /** Consecutive failed timer refreshes, for the retry backoff. */
  let refreshFailures = 0;
  let channel: SyncChannel | null = null;
  let closed = false;
  const listeners = new Set<AuthChangeListener>();
  const stateListeners = new Set<() => void>();
  let writeQueue: Promise<void> = Promise.resolve();

  // ── state & events ──

  function setState(next: Session | null) {
    session = next;
    status = next ? "signed_in" : "signed_out";
    state = { status, session };
    for (const fn of stateListeners) fn();
    schedule();
  }

  function emit(event: AuthChangeEvent, value: Session | null) {
    for (const fn of [...listeners]) {
      try {
        fn(event, value);
      } catch {
        /* a listener must not break the client */
      }
    }
  }

  // ── storage ──

  async function readStored(): Promise<Stored | null | undefined> {
    try {
      const raw = await storage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Stored;
      if (parsed?.v !== 1 || !parsed.session?.accessToken || !parsed.session.refreshToken) return null;
      return parsed;
    } catch {
      // `undefined` = storage unreadable: keep what we hold rather than signing out.
      return undefined;
    }
  }

  function persist(next: Session | null): Promise<void> {
    const value = next ? JSON.stringify({ v: 1, session: next, skewMs } satisfies Stored) : null;
    writeQueue = writeQueue
      .then(async () => {
        if (value === null) await storage.removeItem(storageKey);
        else await storage.setItem(storageKey, value);
      })
      .catch(() => {
        /* storage full or blocked: the in-memory session still works */
      });
    return writeQueue;
  }

  function broadcast(message: SyncMessage) {
    channel?.post(message);
  }

  // ── session construction ──

  function toSession(wire: WireSession, previousUser: SessionUser | null): Session {
    const claims = tryDecodeClaims(wire.token);
    if (typeof claims?.iat === "number") {
      // Learn the server's clock from a token it just minted (ignore jitter under 2 s).
      const measured = claims.iat * 1000 - now();
      skewMs = Math.abs(measured) < 2000 ? 0 : measured;
    }
    return {
      accessToken: wire.token,
      refreshToken: wire.refreshToken,
      expiresAt: typeof claims?.exp === "number" ? claims.exp : null,
      refreshTokenExpiresAt: wire.refreshTokenExpiresAt ?? null,
      user: wire.user ?? previousUser,
    };
  }

  function serverNow(): number {
    return now() + skewMs;
  }

  function isExpiring(s: Session, margin = marginMs): boolean {
    return s.expiresAt !== null && serverNow() >= s.expiresAt * 1000 - margin;
  }

  function refreshTokenExpired(s: Session): boolean {
    if (!s.refreshTokenExpiresAt) return false;
    const at = Date.parse(s.refreshTokenExpiresAt);
    return Number.isFinite(at) && serverNow() >= at;
  }

  /** Adopt a session we obtained ourselves (sign-in, MFA, refresh). */
  async function adopt(next: Session, event: "SIGNED_IN" | "TOKEN_REFRESHED" | "USER_UPDATED"): Promise<Session> {
    if (event !== "TOKEN_REFRESHED") epoch += 1;
    setState(next);
    await persist(next);
    broadcast({ type: "session", from: instanceId, event, value: JSON.stringify({ v: 1, session: next, skewMs } satisfies Stored) });
    emit(event, next);
    return next;
  }

  /** Drop the session locally (no network). */
  async function drop(notify = true): Promise<void> {
    const had = session !== null;
    epoch += 1;
    setState(null);
    await persist(null);
    if (notify) broadcast({ type: "signed_out", from: instanceId });
    if (had) emit("SIGNED_OUT", null);
  }

  /** A session written by another tab. */
  function adoptExternal(stored: Stored | null, event?: AuthChangeEvent) {
    if (closed) return;
    const next = stored?.session ?? null;
    if (sameSession(session, next)) return;
    const wasUser = subjectOf(session);
    const rotation = next !== null && wasUser !== null && wasUser === subjectOf(next) && event !== "SIGNED_IN";
    // A rotation of the same user's session is not a new session: an
    // in-flight refresh of ours may still land. Anything else is.
    if (!rotation) epoch += 1;
    if (stored) skewMs = stored.skewMs ?? skewMs;
    setState(next);
    if (!next) emit("SIGNED_OUT", null);
    else emit(rotation ? (event ?? "TOKEN_REFRESHED") : "SIGNED_IN", next);
  }

  // ── HTTP ──

  function headers(extra?: Record<string, string>): Headers {
    const h = new Headers(options.headers);
    h.set("accept", "application/json");
    h.set("x-lumi-site", options.siteId);
    for (const [k, v] of Object.entries(extra ?? {})) h.set(k, v);
    return h;
  }

  async function send(path: string, init: RequestInit): Promise<{ res: Response; body: unknown }> {
    let res: Response;
    try {
      res = await fetcher(`${base}${path}`, init);
    } catch (err) {
      throw new AuthError("NETWORK_ERROR", "Could not reach the LumiBase server.", { cause: err });
    }
    return { res, body: parseBody(await res.text()) };
  }

  /** Adopt a rotation of this user's session that another tab wrote to shared storage. */
  async function refreshFromStorage(): Promise<void> {
    const stored = await readStored();
    if (stored && session && subjectOf(stored.session) === subjectOf(session) && !sameSession(stored.session, session)) {
      adoptExternal(stored, "TOKEN_REFRESHED");
    }
  }

  /** Best effort and bounded: a server that never answers must not hold up a sign-out. */
  async function revokeBounded(refreshToken: string): Promise<void> {
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const giveUp = new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        abort?.abort();
        resolve();
      }, REVOKE_TIMEOUT_MS);
    });
    const request = send("/api/v1/auth/logout", {
      method: "POST",
      headers: headers({ "content-type": "application/json" }),
      body: JSON.stringify({ refreshToken }),
      ...(abort ? { signal: abort.signal } : {}),
    }).then(
      () => undefined,
      () => undefined, // the token dies with its TTL
    );
    try {
      await Promise.race([request, giveUp]);
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Public endpoint (carries its own credential, or none). */
  async function call<T>(path: string, body?: unknown, method = "POST"): Promise<T> {
    const h = headers();
    if (body !== undefined) h.set("content-type", "application/json");
    const { res, body: out } = await send(path, {
      method,
      headers: h,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) throw AuthError.fromResponse(res.status, out, res.headers);
    return (out as { data: T }).data;
  }

  /** Endpoint that needs the session; refreshes once on an expired-session 401. */
  async function authed<T>(path: string, body?: unknown, method = "POST", retried = false): Promise<T> {
    const token = await getAccessToken();
    if (!token) throw new AuthError("NO_SESSION", "Sign in first.", { status: 401 });
    const h = headers({ authorization: `Bearer ${token}` });
    if (body !== undefined) h.set("content-type", "application/json");
    const { res, body: out } = await send(path, {
      method,
      headers: h,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const error = AuthError.fromResponse(res.status, out, res.headers);
      if (res.status === 401 && !retried && SESSION_401_CODES.has(error.code)) {
        const next = await refreshInternal(token);
        if (next) return authed<T>(path, body, method, true);
      }
      throw error;
    }
    return (out as { data: T }).data;
  }

  // ── refresh ──

  async function refreshInternal(rejectedToken?: string): Promise<Session | null> {
    await ready;
    if (refreshing) return refreshing;
    const startEpoch = epoch;
    const run = lock(`lumibase-auth-refresh:${storageKey}`, async (): Promise<Session | null> => {
      if (epoch !== startEpoch) return session;
      // Another tab may have rotated (or ended) the session while we waited for the lock.
      const stored = await readStored();
      if (stored === null && session && storage.shared) {
        adoptExternal(null);
        return null;
      }
      if (stored && !sameSession(stored.session, session)) {
        adoptExternal(stored, "TOKEN_REFRESHED");
      }
      const current = session;
      if (!current) return null;
      if (current.accessToken !== rejectedToken && !isExpiring(current)) return current;
      const refreshEpoch = epoch;
      if (refreshTokenExpired(current)) {
        await drop();
        return null;
      }

      const { res, body } = await send("/api/v1/auth/refresh", {
        method: "POST",
        headers: headers({ "content-type": "application/json" }),
        body: JSON.stringify({ refreshToken: current.refreshToken }),
      });
      if (!res.ok) {
        if (res.status === 401 || res.status === 403) {
          // Refused: revoked, expired, or reused. Did another tab win the race?
          const again = await readStored();
          if (again && again.session.refreshToken !== current.refreshToken) {
            adoptExternal(again, "TOKEN_REFRESHED");
            return session;
          }
          if (epoch === refreshEpoch) await drop();
          return null;
        }
        // 429 / 5xx: keep the session, report the failure.
        throw AuthError.fromResponse(res.status, body, res.headers);
      }
      const data = (body as { data?: unknown } | null)?.data;
      if (!isWireSession(data)) throw new AuthError("INVALID_RESPONSE", "The refresh answer carried no tokens.");
      if (epoch !== refreshEpoch) {
        // Signed out (or in as someone else) meanwhile: this pair belongs to
        // nobody now. Revoke it instead of keeping it alive.
        void send("/api/v1/auth/logout", {
          method: "POST",
          headers: headers({ "content-type": "application/json" }),
          body: JSON.stringify({ refreshToken: data.refreshToken }),
        }).catch(() => {});
        return session;
      }
      return adopt(toSession(data, current.user), "TOKEN_REFRESHED");
    });
    const tracked = run.finally(() => {
      if (refreshing === tracked) refreshing = null;
    });
    refreshing = tracked;
    return tracked;
  }

  function schedule(retryAfterMs = 0) {
    if (timer) clearTimeout(timer);
    timer = null;
    if (!autoRefresh || closed || !session || session.expiresAt === null) return;
    // A little jitter so tabs on one timer do not all reach for the lock at once.
    // It is ADDED to the due time so the timer fires inside the margin: firing
    // before it finds nothing to refresh and leaves no timer armed.
    const jitter = Math.floor(Math.random() * Math.min(5000, marginMs / 2));
    // After a failed refresh (offline, 5xx, 429) wait before the next attempt:
    // inside the margin the computed delay is 0, which would retry in a tight loop.
    const delay = Math.max(retryAfterMs, session.expiresAt * 1000 - marginMs - serverNow() + jitter);
    timer = setTimeout(() => {
      timer = null;
      refreshInternal().then(
        () => {
          refreshFailures = 0;
          // A run that found nothing to do (the wall clock disagreed with the
          // timer's) re-arms itself; a real refresh already did via setState.
          if (!timer) schedule();
        },
        () => {
          refreshFailures += 1;
          schedule(Math.min(1000 * 2 ** refreshFailures, 60_000) + jitter);
        },
      );
    }, Math.min(delay, 2_147_000_000));
    (timer as { unref?: () => void }).unref?.();
  }

  // ── init ──

  const ready: Promise<void> = (async () => {
    const stored = await readStored();
    if (stored) skewMs = stored.skewMs ?? 0;
    setState(stored?.session ?? null);
    if (options.crossTab ?? isBrowser()) {
      channel = openSyncChannel(
        `lumibase-auth:${storageKey}`,
        {
          storageKey,
          onMessage: (message) => {
            if (message.from === instanceId) return;
            if (message.type === "signed_out") adoptExternal(null);
            else {
              try {
                adoptExternal(JSON.parse(message.value) as Stored, message.event);
              } catch {
                /* malformed message */
              }
            }
          },
          onStorage: (value) => {
            if (value === null) return adoptExternal(null);
            try {
              const parsed = JSON.parse(value) as Stored;
              if (parsed?.v === 1 && parsed.session) adoptExternal(parsed);
            } catch {
              /* foreign write */
            }
          },
        },
        options.broadcastChannel === undefined ? {} : { broadcastChannel: options.broadcastChannel as never },
      );
    }
  })();

  // ── public API ──

  async function getSession(): Promise<Session | null> {
    await ready;
    if (!session) return null;
    if (isExpiring(session)) {
      try {
        return await refreshInternal();
      } catch (err) {
        // Server unreachable: an access token that is still valid is better than none.
        const s = session as Session | null;
        if (s && !isExpiring(s, 0)) return s;
        throw err;
      }
    }
    return session;
  }

  async function getAccessToken(): Promise<string | null> {
    return (await getSession())?.accessToken ?? null;
  }

  async function finishSignIn(data: unknown): Promise<SignInResult> {
    const d = data as ({ status?: string } & Partial<SignInChallenge>) | null;
    if (d?.status === "mfa_required" && typeof d.challengeToken === "string") {
      return {
        status: "mfa_required",
        challenge: { challengeToken: d.challengeToken, expiresIn: d.expiresIn ?? 0, methods: d.methods ?? [] },
      };
    }
    if (!isWireSession(data)) throw new AuthError("INVALID_RESPONSE", "The sign-in answer carried no session.");
    await ready;
    const next = await adopt(toSession(data, null), "SIGNED_IN");
    return { status: "signed_in", session: next };
  }

  async function finishSession(data: unknown): Promise<Session> {
    const result = await finishSignIn(data);
    if (result.status !== "signed_in") throw new AuthError("INVALID_RESPONSE", "Unexpected second-factor challenge.");
    return result.session;
  }

  const realm = (r?: AuthRealm): { realm?: AuthRealm } => {
    const value = r ?? options.realm;
    return value ? { realm: value } : {};
  };

  async function passkeyCeremony(challengeToken?: string, r?: AuthRealm): Promise<SignInResult> {
    const opts = await call<{ ceremonyId: string; options: PasskeyRequestOptionsJSON }>(
      "/api/v1/auth/passkey/options",
      challengeToken ? { challengeToken } : { realm: r ?? options.realm ?? "frontend" },
    );
    const response: PasskeyCredentialJSON = await webauthn.get(opts.options);
    return finishSignIn(
      await call("/api/v1/auth/passkey/verify", {
        ceremonyId: opts.ceremonyId,
        response,
        ...(challengeToken ? { challengeToken } : {}),
      }),
    );
  }

  const signIn = {
    /** Email + password. May answer `mfa_required`: finish with `auth.mfa.*`. */
    password: async (input: { email: string; password: string; realm?: AuthRealm }): Promise<SignInResult> =>
      finishSignIn(await call("/api/v1/auth/login", { email: input.email, password: input.password, ...realm(input.realm) })),

    /** Passwordless email code: `request` sends it, `verify` signs in. Needs `auth.frontendMfa` passwordless on the site. */
    emailOtp: {
      request: (input: { email: string; realm?: AuthRealm }) =>
        call<AuthFlowStatus<"requested">>("/api/v1/auth/otp/request", { email: input.email, ...realm(input.realm) }),
      verify: async (input: { email: string; code: string; realm?: AuthRealm }): Promise<SignInResult> =>
        finishSignIn(await call("/api/v1/auth/otp/verify", { email: input.email, code: input.code, ...realm(input.realm) })),
    },

    /** Sign-in link by email. `redirectUrl` must be on one of the site's frontend origins. */
    magicLink: {
      request: (input: { email: string; redirectUrl: string; realm?: AuthRealm }) =>
        call<AuthFlowStatus<"requested">>("/api/v1/auth/magic-link/request", {
          email: input.email,
          redirectUrl: input.redirectUrl,
          ...realm(input.realm),
        }),
      /** Redeem the `token` from the link (pass it, or the full URL the link opened). */
      verify: async (input: { token?: string; url?: string | URL; realm?: AuthRealm } = {}): Promise<SignInResult> => {
        const href = input.url ?? currentHref();
        const token = input.token ?? (href ? new URL(String(href)).searchParams.get("token") : null);
        if (!token) throw new AuthError("MAGIC_LINK_MISSING", "No sign-in link token in the URL.");
        return finishSignIn(await call("/api/v1/auth/magic-link/verify", { token, ...realm(input.realm) }));
      },
    },

    /** Social sign-in (OAuth / OIDC at the provider; PKCE between this app and the CMS). */
    social: {
      providers: () => call<Array<{ provider: string }>>("/api/v1/auth/social/providers", undefined, "GET"),
      /**
       * Start: keeps a PKCE verifier and a `state` in storage, asks the CMS for
       * the provider URL and (in a browser) navigates there.
       */
      start: async (input: SocialStartInput): Promise<{ authorizationUrl: string; expiresIn: number }> => {
        const codeVerifier = randomToken(48);
        const clientState = randomToken(16);
        await storage.setItem(
          pkceKey,
          JSON.stringify({ codeVerifier, state: clientState, provider: input.provider, createdAt: now() }),
        );
        const out = await call<{ authorizationUrl: string; expiresIn: number }>(
          `/api/v1/auth/social/${encodeURIComponent(input.provider)}/start`,
          { redirectUri: input.redirectUri, codeChallenge: await s256(codeVerifier), codeChallengeMethod: "S256", state: clientState },
        );
        if ((input.redirect ?? isBrowser()) && isBrowser()) browser().location?.assign(out.authorizationUrl);
        return out;
      },
      /** Finish on the `redirectUri` page: checks `state`, redeems `code` with the stored verifier. */
      callback: async (url?: string | URL): Promise<SignInResult> => {
        const href = url ?? currentHref();
        if (!href) throw new AuthError("SOCIAL_CALLBACK_INVALID", "Pass the callback URL.");
        const params = new URL(String(href)).searchParams;
        type Pending = { codeVerifier?: string; state?: string } | null;
        let pending: Pending;
        try {
          pending = JSON.parse((await storage.getItem(pkceKey)) ?? "null") as Pending;
        } catch {
          pending = null;
        }
        // One attempt per start, whatever happens next.
        await storage.removeItem(pkceKey);
        const error = params.get("error");
        if (error) throw new AuthError(error, `Social sign-in failed (${error}).`);
        const code = params.get("code");
        if (!code) throw new AuthError("SOCIAL_CALLBACK_INVALID", "The callback URL has no code.");
        if (!pending?.codeVerifier || !pending.state || params.get("state") !== pending.state) {
          throw new AuthError("SOCIAL_STATE_MISMATCH", "This sign-in was not started here, or was started again. Start over.");
        }
        return finishSignIn(await call("/api/v1/auth/social/exchange", { code, codeVerifier: pending.codeVerifier }));
      },
    },

    /** Passwordless passkey (discoverable credential). Browser, or a `webauthn` adapter. */
    passkey: (input: { realm?: AuthRealm } = {}): Promise<SignInResult> => passkeyCeremony(undefined, input.realm),
  };

  /**
   * Second factor after `signIn.*` answered `mfa_required`. A challenge is
   * single-use: ANY attempt spends it, a wrong code included — on
   * `INVALID_CODE` start the sign-in again for a new challenge.
   */
  const mfa = {
    verifyTotp: async (input: { challengeToken: string; code: string }) =>
      finishSession(await call("/api/v1/auth/verify-totp", input)),
    verifyRecoveryCode: async (input: { challengeToken: string; recoveryCode: string }) =>
      finishSession(await call("/api/v1/auth/verify-totp", input)),
    verifyPasskey: async (input: { challengeToken: string }) => {
      const result = await passkeyCeremony(input.challengeToken);
      if (result.status !== "signed_in") throw new AuthError("INVALID_RESPONSE", "Unexpected second-factor challenge.");
      return result.session;
    },
    sendEmailCode: (input: { challengeToken: string }) =>
      call<AuthFlowStatus<"sent"> & { expiresIn?: number }>("/api/v1/auth/email-otp/send", input),
    verifyEmailCode: async (input: { challengeToken: string; code: string }) =>
      finishSession(await call("/api/v1/auth/verify-email-otp", input)),

    totp: {
      status: () => authed<TotpStatus>("/api/v1/me/tfa", undefined, "GET"),
      /** Step 1: a new secret and `otpauth://` URL to show as a QR code. */
      enroll: (input: { password: string }) => authed<{ secret: string; otpauthUrl: string }>("/api/v1/me/tfa/setup", input),
      /** Step 2: prove the app has the secret. Returns the recovery codes (show once). */
      confirm: async (input: { secret: string; code: string }) => {
        const out = await authed<{ recoveryCodes: string[]; session?: unknown; [k: string]: unknown }>("/api/v1/me/tfa/confirm", input);
        // A first factor upgrades this session (other sessions were signed out).
        if (isWireSession(out.session)) await adopt(toSession(out.session, session?.user ?? null), "USER_UPDATED");
        return { recoveryCodes: out.recoveryCodes };
      },
      /** Turn TOTP off. The CMS ends every session of the account, this one included. */
      disable: async (input: { password: string; code?: string; recoveryCode?: string }) => {
        const out = await authed<{ disabled: boolean }>("/api/v1/me/tfa", input, "DELETE");
        await drop();
        return out;
      },
    },

    recoveryCodes: {
      /** New TOTP recovery codes (old ones stop working). */
      regenerate: (input: { password: string; code: string }) =>
        authed<{ recoveryCodes: string[] }>("/api/v1/me/tfa/recovery-codes", input),
      /** New recovery codes for an account whose only factor is a passkey. */
      regenerateForPasskeys: (input: { password: string }) =>
        authed<{ recoveryCodes: string[] }>("/api/v1/me/passkeys/recovery-codes", input),
    },

    passkeys: {
      list: () =>
        authed<{ passkeys: Passkey[]; recoveryCodesRemaining: number; totpEnabled: boolean; available: boolean }>(
          "/api/v1/me/passkeys",
          undefined,
          "GET",
        ),
      /** Register a passkey on this device (password step-up, then the browser ceremony). */
      register: async (input: { password: string; name?: string }) => {
        const opts = await authed<{ ceremonyId: string; options: PasskeyCreationOptionsJSON }>(
          "/api/v1/me/passkeys/registration-options",
          { password: input.password },
        );
        const response = await webauthn.create(opts.options);
        const out = await authed<{ passkey: Passkey; recoveryCodes: string[] | null; session?: unknown }>("/api/v1/me/passkeys", {
          ceremonyId: opts.ceremonyId,
          response,
          ...(input.name ? { name: input.name } : {}),
        });
        if (isWireSession(out.session)) await adopt(toSession(out.session, session?.user ?? null), "USER_UPDATED");
        return { passkey: out.passkey, recoveryCodes: out.recoveryCodes ?? null };
      },
      rename: (id: string, name: string) => authed<Passkey>(`/api/v1/me/passkeys/${encodeURIComponent(id)}`, { name }, "PATCH"),
      /** Remove a passkey. Removing the last factor ends the session (`signedOut: true`). */
      remove: async (id: string, input: { password: string }) => {
        const out = await authed<{ deleted: boolean; signedOut: boolean }>(
          `/api/v1/me/passkeys/${encodeURIComponent(id)}`,
          input,
          "DELETE",
        );
        if (out.signedOut) await drop();
        return out;
      },
    },
  };

  const password = {
    /** Change the password. The CMS signs out every session, this one included. */
    change: async (input: { currentPassword: string; newPassword: string }) => {
      const out = await authed<AuthFlowStatus<"password_changed">>("/api/v1/me/change-password", input);
      await drop();
      return out;
    },
    /** Email a reset link (same answer whether or not the address has an account). */
    forgot: (input: { email: string; realm?: AuthRealm }) =>
      call<AuthFlowStatus<string>>("/api/v1/auth/forgot-password", { email: input.email, ...realm(input.realm) }),
    /** Set a new password with the token from the reset link. */
    reset: (input: { token: string; password: string; realm?: AuthRealm }) =>
      call<AuthFlowStatus<"reset">>("/api/v1/auth/reset-password", { token: input.token, password: input.password, ...realm(input.realm) }),
    /** The site's password rules (to validate a form before submitting). */
    policy: (input: { realm?: AuthRealm } = {}) => {
      const r = input.realm ?? options.realm;
      return call<Record<string, unknown>>(`/api/v1/auth/password-policy${r ? `?realm=${encodeURIComponent(r)}` : ""}`, undefined, "GET");
    },
  };

  const email = {
    /** Activate an account with the token from the verification email. */
    verify: (input: { token: string }) => call<AuthFlowStatus<"verified" | "already_verified">>("/api/v1/auth/verify-email", input),
    /** Send the verification email again (same answer whether or not the address exists). */
    resendVerification: (input: { email: string }) => call<AuthFlowStatus<string>>("/api/v1/auth/resend-verification", input),
  };

  /**
   * `fetch` that sends the session's bearer (and the site header) to the CMS
   * origin — never to other origins — refreshing ahead of expiry and once
   * more on a 401. Hand it to
   * `createLumiClient({ url, siteId, token: "", fetcher: auth.fetch })`.
   */
  async function authFetch(input: FetchInput, init: RequestInit = {}): Promise<Response> {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== baseOrigin) return fetcher(request);
    // Buffer the body once so the request can be sent again after a refresh.
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const send = (token: string | null) => {
      const headers = new Headers(request.headers);
      if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
      if (!headers.has("x-lumi-site")) headers.set("x-lumi-site", options.siteId);
      return fetcher(request.url, {
        method: request.method,
        headers,
        body,
        signal: request.signal,
        credentials: request.credentials,
        redirect: request.redirect,
      });
    };
    const token = await getAccessToken();
    const res = await send(token);
    const path = new URL(request.url).pathname;
    // Sign-in routes answer 401 about their own credential, not the session.
    const ownCredential = path.startsWith("/api/v1/auth/") && path !== "/api/v1/auth/me";
    if (res.status === 401 && token && !ownCredential) {
      const next = await refreshInternal(token).catch(() => null);
      // One retry, even if the new token happens to read the same.
      if (next) return send(next.accessToken);
    }
    return res;
  }

  return {
    /** Resolves once the stored session has been loaded. */
    ready,
    /** Current state, synchronously (for UI bindings). */
    getState: (): AuthState => state,
    /** Subscribe to raw state changes (for `useSyncExternalStore`). Returns unsubscribe. */
    subscribe(fn: () => void): () => void {
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    /**
     * Listen for auth events. Fires `INITIAL_SESSION` once the stored session
     * is loaded, then `SIGNED_IN`, `TOKEN_REFRESHED`, `USER_UPDATED`,
     * `SIGNED_OUT` — including those caused by other tabs. Returns unsubscribe.
     */
    onAuthStateChange(fn: AuthChangeListener): () => void {
      let active = true;
      void ready.then(() => {
        if (!active) return;
        listeners.add(fn);
        try {
          fn("INITIAL_SESSION", session);
        } catch {
          /* ignore */
        }
      });
      return () => {
        active = false;
        listeners.delete(fn);
      };
    },
    /** The session, refreshed first if it is about to expire. `null` when signed out. */
    getSession,
    /** The access token, refreshed first if needed. */
    getAccessToken,
    /** Refresh now (single-flight). Resolves `null` if the session ended. */
    refreshSession: () => refreshInternal(session?.accessToken),
    /** The signed-in user as the CMS sees them (`GET /api/v1/auth/me`). */
    getUser: () => authed<CurrentUser>("/api/v1/auth/me", undefined, "GET"),

    /** Create an account. The CMS emails a verification link; sign in after verifying. */
    signUp: (input: SignUpInput) => call<AuthFlowStatus<"pending_verification">>("/api/v1/auth/register", input),
    signIn,
    /**
     * Sign out. `local` (default) ends this session, `global` every session of
     * the account, `others` all but this one (and keeps this one). The local
     * session is dropped even when the server cannot be reached.
     */
    async signOut(input: { scope?: "local" | "global" | "others" } = {}): Promise<void> {
      await ready;
      const scope = input.scope ?? "local";
      if (scope === "others") {
        await authed("/api/v1/me/sessions?scope=others", undefined, "DELETE");
        return;
      }
      // Let an in-flight refresh land first so we revoke the token that is live now.
      if (refreshing) await refreshing.catch(() => null);
      if (scope === "global") {
        await refreshFromStorage();
        try {
          if (session) await authed("/api/v1/me/sessions?scope=all", undefined, "DELETE");
        } catch (err) {
          await drop();
          throw err;
        }
        await drop();
        return;
      }
      // Local: another tab may have rotated the refresh token without this one
      // hearing of it (no broadcast, no Web Locks). Revoking our stale copy
      // would leave the live token alive. Re-read storage under the refresh
      // lock, drop the local session first, then revoke the latest token,
      // bounded so an unreachable server cannot keep the user signed in.
      const latest = await lock(`lumibase-auth-refresh:${storageKey}`, async () => {
        await refreshFromStorage();
        const current = session;
        await drop();
        return current;
      });
      if (latest) await revokeBounded(latest.refreshToken);
    },
    mfa,
    password,
    email,
    fetch: (input: FetchInput, init?: RequestInit) => authFetch(input, init),
    /** Adopt tokens obtained elsewhere (e.g. a server-side sign-in handed to the browser). */
    setSession: async (tokens: { accessToken: string; refreshToken: string; refreshTokenExpiresAt?: string; user?: SessionUser }) => {
      await ready;
      return adopt(
        toSession(
          { token: tokens.accessToken, refreshToken: tokens.refreshToken, refreshTokenExpiresAt: tokens.refreshTokenExpiresAt, user: tokens.user },
          null,
        ),
        "SIGNED_IN",
      );
    },
    /** Stop timers and cross-tab listeners. The stored session is kept. */
    close(): void {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      channel?.close();
      channel = null;
      listeners.clear();
      stateListeners.clear();
    },
  };
}
