/**
 * LumiBase JS SDK
 * Composable Client Architecture
 */

import { DefaultSchema } from "./types";

export interface LumiClientOptions {
  /** Base URL of the API, e.g. `http://127.0.0.1:1989` or `https://api.lumibase.dev`. */
  url: string;
  /**
   * Bearer token: a session JWT, an API key (`lbk_…`), or `dev:<email>:<role>`
   * in dev mode (`LUMIBASE_DEV_AUTH=true`). Pass `""` for a client that has no
   * session yet (an app before its user signs in): no `Authorization` header
   * is sent until {@link LumiClient.setSession} gives it one — or use
   * `fetcher: auth.fetch` from `createAuthClient` to let it manage the session.
   */
  token: string;
  /** Active tenant id. Sent as `X-Lumi-Site`. */
  siteId: string;
  /** Override fetch (Node/Workers polyfills). Defaults to `globalThis.fetch`. */
  fetcher?: typeof fetch;
  /** Additional headers sent with every request. */
  headers?: Record<string, string>;
  /**
   * Invoked once whenever the server answers a request with `401
   * Unauthorized` — i.e. the bearer token is missing, expired, or no
   * longer valid for the resolved site/user. Fires before the `LumiError`
   * is thrown so a host (e.g. Studio) can clear the stale token and route
   * the operator back to the login screen. Errors thrown by the callback
   * are swallowed so they never mask the original `LumiError`.
   *
   * When auto-refresh is enabled (see `refreshToken`), `onUnauthorized`
   * fires only AFTER a refresh attempt has also failed.
   */
  onUnauthorized?: () => void;
  /**
   * Rotating refresh token (body transport). When set, a `401` triggers a
   * single `POST /api/v1/auth/refresh` with this token; on success the new
   * access token is adopted and the original request is retried once. The
   * refresh token rotates each call, so the new pair is surfaced via
   * {@link onTokensRefreshed} for the host to persist. Omit to keep the
   * legacy behaviour (no retry; `onUnauthorized` fires immediately).
   */
  refreshToken?: string;
  /**
   * Called after a successful silent refresh with the rotated token pair so
   * the host can persist them (the old refresh token is now revoked).
   */
  onTokensRefreshed?: (tokens: {
    token: string;
    refreshToken: string;
    refreshTokenExpiresAt?: string;
  }) => void;
}

export interface LumiResponse<T> {
  data: T;
  meta?: Record<string, unknown>;
}

export interface LumiErrorBody {
  errors: Array<{
    code: string;
    message: string;
    path?: string | string[];
    risk?: string;
    trace?: unknown;
    [key: string]: unknown;
  }>;
}

export class LumiError extends Error {
  /**
   * Seconds the server asked the caller to wait (`Retry-After`), or `null`
   * when the response carried none — e.g. a 429 site budget or rate limit.
   */
  public readonly retryAfter: number | null;

  constructor(
    public status: number,
    public body: LumiErrorBody | any,
    headers?: Headers,
  ) {
    super(body?.errors?.[0]?.message ?? `LumiBase ${status}`);
    this.name = "LumiError";
    this.retryAfter = parseRetryAfter(headers?.get("retry-after") ?? null);
  }
}

/** `Retry-After` as delta-seconds or an HTTP-date, normalised to whole seconds. */
function parseRetryAfter(value: string | null): number | null {
  if (value === null) return null;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const at = Date.parse(trimmed);
  if (Number.isNaN(at)) return null;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

function parseResponseBody(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function toErrorBody(status: number, body: unknown): LumiErrorBody {
  if (
    body &&
    typeof body === "object" &&
    Array.isArray((body as { errors?: unknown }).errors)
  ) {
    return body as LumiErrorBody;
  }

  const message =
    typeof body === "string" && body.trim()
      ? body.trim()
      : `LumiBase ${status}`;

  return {
    errors: [
      {
        code: "HTTP_ERROR",
        message,
      },
    ],
  };
}

export interface LumiClient<TSchema extends DefaultSchema = DefaultSchema> {
  url: string;
  token: string;
  /** The refresh token the client holds now, if any. It rotates on every refresh. */
  readonly refreshToken?: string;
  siteId: string;
  fetcher: typeof fetch;
  rawRequest: <T>(path: string, init?: RequestInit) => Promise<LumiResponse<T>>;
  /**
   * Like `rawRequest`, but resolves with the unread `Response` so the caller
   * can stream the body (downloads, exports). Same auth headers and the same
   * silent refresh on 401; a non-2xx status still throws `LumiError`.
   */
  rawFetch: (path: string, init?: RequestInit) => Promise<Response>;
  request: <Output>(command: (client: LumiClient<TSchema>) => Promise<Output>) => Promise<Output>;
  /**
   * Adopt a session (after sign-in) or drop it (`null`, after sign-out).
   * Later requests send the new access token, and a 401 refreshes with the
   * new refresh token. Does not call `onTokensRefreshed`: the caller already
   * holds the pair it passes in.
   */
  setSession: (session: { token: string; refreshToken?: string } | null) => void;
  /**
   * Add a plugin's methods to this client. Chains keep every earlier plugin's
   * methods in the type: `createLumiClient(…).with(legacyRest()).with(auth())`.
   */
  with<Extension>(plugin: (client: LumiClient<TSchema>) => Extension): this & Extension;
}

/** Sent by a server with a read replica; see `docs/en/operations/read-replicas.md`. */
const READ_AFTER_HEADER = "x-lumibase-read-after";

const REFRESH_PATH = "/api/v1/auth/refresh";

/**
 * Auth routes that carry their own credential (a password, a one-time code, a
 * challenge or refresh token) and need no session. A 401 from one of them is
 * about that credential — a wrong password, a wrong code — not about an
 * expired session, so the client must not refresh and send it again: the
 * failed attempt would count twice against the lockout, and a single-use
 * challenge would answer the second try with a different error.
 */
const OWN_CREDENTIAL_PATHS = new Set(
  [
    "login",
    "register",
    "verify-email",
    "resend-verification",
    "forgot-password",
    "reset-password",
    "accept-invite",
    "refresh",
    "logout",
    "verify-totp",
    "passkey/options",
    "passkey/verify",
    "email-otp/send",
    "verify-email-otp",
    "otp/request",
    "otp/verify",
    "magic-link/request",
    "magic-link/verify",
  ].map((name) => `/api/v1/auth/${name}`),
);

function carriesOwnCredential(path: string): boolean {
  return OWN_CREDENTIAL_PATHS.has(path.split(/[?#]/, 1)[0] ?? path);
}

export function createLumiClient<TSchema extends DefaultSchema = DefaultSchema>(
  opts: LumiClientOptions,
): LumiClient<TSchema> {
  const fetcher = opts.fetcher ?? globalThis.fetch;
  const base = opts.url.replace(/\/$/, "");

  // Mutable session state: the access token rotates on silent refresh.
  let currentToken = opts.token;
  let currentRefreshToken = opts.refreshToken;
  // Single-flight guard so a burst of parallel 401s triggers ONE refresh.
  let refreshInFlight: Promise<boolean> | null = null;
  // Bumped by `setSession`. A refresh or a 401 that belongs to an earlier
  // session must not touch the one the client holds now: a refresh landing
  // after a sign-out would bring the session back, and after a sign-in as
  // someone else it would put the previous user's token on the client.
  let sessionEpoch = 0;
  // Read-your-writes against a server with a read replica: the server says
  // until when this client must read the primary, and the client sends it back.
  // Unset until a server asks, so other servers never see the header.
  let readAfter: number | null = null;

  function noteReadAfter(headers: Headers | undefined): void {
    const raw = headers?.get?.(READ_AFTER_HEADER);
    if (raw && /^\d{1,15}$/.test(raw)) readAfter = Math.max(readAfter ?? 0, Number(raw));
  }

  async function attemptRefresh(): Promise<boolean> {
    if (!currentRefreshToken) return false;
    if (!refreshInFlight) {
      const epoch = sessionEpoch;
      refreshInFlight = (async () => {
        try {
          const res = await fetcher(`${base}${REFRESH_PATH}`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-lumi-site": opts.siteId,
            },
            // Body transport is CSRF-exempt (the token isn't ambient).
            body: JSON.stringify({ refreshToken: currentRefreshToken }),
          });
          if (!res.ok) return false;
          const data = (parseResponseBody(await res.text()) as
            | { data?: { token?: string; refreshToken?: string; refreshTokenExpiresAt?: string } }
            | null)?.data;
          if (!data?.token || !data.refreshToken) return false;
          if (epoch !== sessionEpoch) return false;
          currentToken = data.token;
          currentRefreshToken = data.refreshToken;
          try {
            opts.onTokensRefreshed?.({
              token: data.token,
              refreshToken: data.refreshToken,
              refreshTokenExpiresAt: data.refreshTokenExpiresAt,
            });
          } catch {
            /* a throwing persist handler must not abort the retry */
          }
          return true;
        } catch {
          return false;
        } finally {
          // `setSession` already cleared the guard for the session that replaced this one.
          if (epoch === sessionEpoch) refreshInFlight = null;
        }
      })();
    }
    return refreshInFlight;
  }

  /**
   * Whether a 401 means the session the client holds is over, which is what
   * `onUnauthorized` reports. Not when the request was sent under a session
   * that has since been replaced, and not when a sign-in route refused a
   * credential. A refused refresh does end the session.
   */
  function sessionEnded(path: string, epoch: number): boolean {
    if (epoch !== sessionEpoch) return false;
    return !carriesOwnCredential(path) || path.split(/[?#]/, 1)[0] === REFRESH_PATH;
  }

  function buildHeaders(init: RequestInit): Headers {
    const headers = new Headers(init.headers);
    for (const [key, value] of Object.entries(opts.headers ?? {})) {
      headers.set(key, value);
    }
    // No session yet: send no bearer at all rather than a malformed `Bearer `.
    if (currentToken) headers.set("authorization", `Bearer ${currentToken}`);
    headers.set("x-lumi-site", opts.siteId);
    if (readAfter !== null) headers.set(READ_AFTER_HEADER, String(readAfter));
    // FormData sets its own multipart boundary; never override it.
    const isForm = typeof FormData !== "undefined" && init.body instanceof FormData;
    if (!headers.has("content-type") && init.body && !isForm) {
      headers.set("content-type", "application/json");
    }
    return headers;
  }

  async function rawFetch(
    path: string,
    init: RequestInit = {},
    retried = false,
  ): Promise<Response> {
    const epoch = sessionEpoch;
    const res = await fetcher(`${base}${path}`, { ...init, headers: buildHeaders(init) });
    noteReadAfter(res.headers);
    if (res.ok) return res;
    if (
      res.status === 401 &&
      !retried &&
      currentRefreshToken &&
      !carriesOwnCredential(path) &&
      (await attemptRefresh())
    ) {
      return rawFetch(path, init, true);
    }
    if (res.status === 401 && opts.onUnauthorized && sessionEnded(path, epoch)) {
      try {
        opts.onUnauthorized();
      } catch {
        /* ignore */
      }
    }
    throw new LumiError(res.status, toErrorBody(res.status, parseResponseBody(await res.text())), res.headers);
  }

  async function rawRequest<T>(
    path: string,
    init: RequestInit = {},
    retried = false,
  ): Promise<LumiResponse<T>> {
    const headers = buildHeaders(init);
    const epoch = sessionEpoch;

    const res = await fetcher(`${base}${path}`, { ...init, headers });
    noteReadAfter(res.headers);
    const text = await res.text();
    const body = parseResponseBody(text);

    if (!res.ok) {
      // Silent refresh + single retry. Skip for routes that carry their own
      // credential (the refresh call itself, sign-in, second factor…) and
      // when no refresh token is configured (legacy behaviour preserved).
      if (
        res.status === 401 &&
        !retried &&
        currentRefreshToken &&
        !carriesOwnCredential(path)
      ) {
        if (await attemptRefresh()) {
          return rawRequest<T>(path, init, true);
        }
      }
      if (res.status === 401 && opts.onUnauthorized && sessionEnded(path, epoch)) {
        // Best-effort: a throwing handler must not mask the LumiError.
        try {
          opts.onUnauthorized();
        } catch {
          /* ignore */
        }
      }
      throw new LumiError(res.status, toErrorBody(res.status, body), res.headers);
    }
    return body as LumiResponse<T>;
  }

  const baseClient = {
    url: opts.url,
    get token() {
      return currentToken;
    },
    get refreshToken() {
      return currentRefreshToken;
    },
    siteId: opts.siteId,
    fetcher,
    rawRequest,
    rawFetch: (path: string, init?: RequestInit) => rawFetch(path, init),
    setSession(session: { token: string; refreshToken?: string } | null) {
      currentToken = session?.token ?? "";
      currentRefreshToken = session?.refreshToken;
      sessionEpoch += 1;
      refreshInFlight = null;
    },
    async request<Output>(command: (client: LumiClient<TSchema>) => Promise<Output>): Promise<Output> {
      return command(this as unknown as LumiClient<TSchema>);
    },
    with<Extension>(plugin: (client: LumiClient<TSchema>) => Extension) {
      const ext = plugin(this as unknown as LumiClient<TSchema>);
      return Object.assign(this, ext) as unknown as LumiClient<TSchema> & Extension;
    }
  };

  return baseClient as LumiClient<TSchema>;
}
