/**
 * `createOidcClient` — sign end users in through any OpenID Connect provider
 * (a hosted login page) with the authorization code flow and PKCE (S256).
 *
 * Standards it follows, and what it checks:
 *
 * - Discovery (OIDC Discovery 1.0): the provider's metadata is fetched from
 *   `<issuer>/.well-known/openid-configuration`, and its `issuer` must equal
 *   the configured one exactly. Endpoints must be `https` (loopback `http` is
 *   allowed for local development).
 * - Authorization code + PKCE S256 (RFC 7636) only. There is no implicit or
 *   hybrid flow: a callback that carries tokens in the URL is refused.
 * - `state` (CSRF) and `nonce` (replay) are random per attempt, stored until
 *   the callback, and single-use. A callback whose `state` was not issued
 *   here, or has expired (10 minutes), is refused.
 * - The authorization response's `iss` (RFC 9207) must equal the issuer when
 *   present, and must be present when the provider advertises
 *   `authorization_response_iss_parameter_supported`.
 * - The ID token is verified with the provider's JWKS through
 *   `verifyAccessToken` (same bounded, rate-limited key cache): signature,
 *   algorithm pinned to asymmetric ones (`none` and `HS*` refused), `iss`,
 *   `aud` contains the client id, `azp` when several audiences, `exp`,
 *   `iat`/`nbf`, `nonce`, and `at_hash` when present.
 *
 * Session handling matches `createAuthClient`: ONE refresh at a time
 * (single-flight), across tabs a Web Lock and a storage re-read that adopts a
 * rotation another tab already made, a refused refresh re-checks storage
 * before signing out, a refresh that lands after a sign-out is revoked, timer
 * retries back off (2 s … 60 s), and cross-tab sync is on only in a browser.
 *
 * Platform hooks (storage, crypto, the redirect) are pluggable, so the same
 * client runs in a browser SPA, a Next.js client component and React Native /
 * Expo (open the URL in an auth session, hand the returned URL back).
 */

import { bytesToBase64Url, decodeJwt, type JwtClaims } from "./encoding";
import { AuthError } from "./errors";
import { defaultStorage, type AuthStorage } from "./storage";
import { defaultLock, openSyncChannel, type BroadcastChannelCtor, type LockFn, type SyncChannel, type SyncMessage } from "./sync";
import { JwksCache, TokenVerificationError, verifyAccessToken, type AsymmetricAlgorithm } from "./verify";

// ── public types ─────────────────────────────────────────────────────────

/** Provider metadata (OIDC Discovery 1.0 §3, RFC 8414, RFC 9207). Unknown fields pass through. */
export interface OidcProviderMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  end_session_endpoint?: string;
  revocation_endpoint?: string;
  scopes_supported?: string[];
  response_types_supported?: string[];
  code_challenge_methods_supported?: string[];
  id_token_signing_alg_values_supported?: string[];
  prompt_values_supported?: string[];
  authorization_response_iss_parameter_supported?: boolean;
  [key: string]: unknown;
}

/** Claims of a verified ID token. Profile and organization claims are whatever the provider sends. */
export interface IdTokenClaims extends JwtClaims {
  iss: string;
  sub: string;
  aud: string | string[];
  exp: number;
  iat?: number;
  nonce?: string;
  azp?: string;
  auth_time?: number;
  name?: string;
  given_name?: string;
  family_name?: string;
  preferred_username?: string;
  email?: string;
  email_verified?: boolean;
  picture?: string;
}

export interface OidcSession {
  accessToken: string;
  /** `Bearer` (other token types are refused). */
  tokenType: string;
  /** `null` when the provider issued none (ask for `offline_access`). */
  refreshToken: string | null;
  /** The raw ID token: needed as `id_token_hint` at sign-out. */
  idToken: string;
  /** Access-token expiry in ms since epoch (this device's clock, from `expires_in`), `null` if unknown. */
  expiresAt: number | null;
  scope: string | null;
  /** Verified ID-token claims (refreshed when the provider sends a new ID token). */
  claims: IdTokenClaims;
}

export type OidcStatus = "loading" | "signed_in" | "signed_out";

export interface OidcState {
  status: OidcStatus;
  session: OidcSession | null;
}

export type OidcChangeEvent = "INITIAL_SESSION" | "SIGNED_IN" | "SIGNED_OUT" | "TOKEN_REFRESHED";

export type OidcChangeListener = (event: OidcChangeEvent, session: OidcSession | null) => void;

/** Randomness and hashing. Defaults to `globalThis.crypto` (WebCrypto). */
export interface OidcCrypto {
  /** Fill `bytes` with cryptographically secure random values (and return it). */
  getRandomValues(bytes: Uint8Array): Uint8Array;
  digest(algorithm: "SHA-256" | "SHA-384" | "SHA-512", data: Uint8Array): Promise<ArrayBuffer | Uint8Array>;
}

export interface OidcOpenUrlContext {
  kind: "sign_in" | "sign_out";
  /** The URL the provider will send the user back to. */
  returnUrl: string | undefined;
}

/**
 * Takes the user to the provider. Return:
 * - nothing (`undefined`) after navigating away — a browser page; the
 *   callback page calls `handleRedirectCallback()`;
 * - the URL the provider redirected back to — an auth session that resolves
 *   in place (React Native / Expo `openAuthSessionAsync`, a desktop webview);
 *   the client finishes the sign-in itself;
 * - `null` when the user cancelled.
 */
export type OidcOpenUrl = (url: string, context: OidcOpenUrlContext) => void | string | null | Promise<void | string | null>;

export interface OidcClientOptions {
  /** The provider's issuer identifier, exactly as its discovery document states it. */
  issuer: string;
  /** This app's client id at the provider (a public client: no secret). */
  clientId: string;
  /** Where the provider sends the user back after sign-in. Must be registered at the provider. */
  redirectUri: string;
  /** Where the provider sends the user after sign-out (RP-initiated logout). Must be registered. */
  postLogoutRedirectUri?: string;
  /**
   * Requested scopes. Default `openid profile email`, plus `offline_access`
   * when the provider lists it in `scopes_supported` (needed for a refresh token).
   * `openid` is always added.
   */
  scope?: string | string[];
  /** Extra authorization parameters on every sign-in (`audience`, `resource`, `ui_locales`, …). */
  authorizationParams?: Record<string, string>;
  /** Skip discovery and use this metadata (still validated). */
  metadata?: OidcProviderMetadata;
  /**
   * Accepted ID-token algorithms. Default: the asymmetric ones the provider
   * lists in `id_token_signing_alg_values_supported`, else `RS256` (the OIDC
   * default). `none` and `HS*` are never accepted.
   */
  idTokenAlgorithms?: AsymmetricAlgorithm[];
  /** Allowed clock difference for ID-token `exp`/`iat`/`nbf`, seconds. Default 120, capped at 300. */
  clockSkewSeconds?: number;
  /** Origins that get the access token from `oidc.fetch` (e.g. your API). Default: none. */
  resourceOrigins?: string[];
  /** Session storage. Default: `localStorage` in a browser, memory elsewhere. */
  storage?: AuthStorage;
  /** Storage key. Default `lumibase.oidc.<clientId>`. */
  storageKey?: string;
  fetcher?: typeof fetch;
  /** How to take the user to the provider. Default: `location.assign` in a browser. */
  openUrl?: OidcOpenUrl;
  crypto?: OidcCrypto;
  /** Refresh this many seconds before the access token expires. Default 60. */
  refreshMarginSeconds?: number;
  /** Refresh on a timer ahead of expiry. Default: on in a browser and React Native, off elsewhere. */
  autoRefresh?: boolean;
  /** Sync across tabs. Default: on in a browser only (see `AuthClientOptions.crossTab`). */
  crossTab?: boolean;
  /** Cross-tab lock. Default: Web Locks, else in-process. */
  lock?: LockFn;
  /** JWKS cache for ID-token keys. Default: the shared one `verifyAccessToken` uses. */
  jwksCache?: JwksCache;
  /** Allow `http://` provider endpoints that are not loopback. Never in production. */
  allowInsecureHttp?: boolean;
  /** @internal Tests. */
  broadcastChannel?: BroadcastChannelCtor | false;
  /** @internal Tests: current time in ms. */
  now?: () => number;
}

export interface OidcSignInOptions {
  /** Where to send the user in the app afterwards; returned by `handleRedirectCallback`. */
  returnTo?: string;
  /** `login`, `consent`, `select_account`, `none`, `create`. */
  prompt?: string;
  loginHint?: string;
  /** Extra authorization parameters for this sign-in (provider-specific, e.g. `organization`). */
  params?: Record<string, string>;
  /** Override `redirectUri` for this sign-in (must be registered too). */
  redirectUri?: string;
}

export type OidcSignInResult =
  | { status: "redirected"; url: string }
  | { status: "signed_in"; session: OidcSession; returnTo: string | null }
  | { status: "cancelled" };

export interface OidcSignOutOptions {
  /** Revoke the refresh token at the provider first (when it has a `revocation_endpoint`). Default `true`. */
  revoke?: boolean;
  /** End the provider's session too (when it has an `end_session_endpoint`). Default `true`. */
  endProviderSession?: boolean;
  /** Override `postLogoutRedirectUri`. */
  postLogoutRedirectUri?: string;
}

export type OidcErrorCode =
  | "OIDC_DISCOVERY_FAILED"
  | "OIDC_DISCOVERY_INVALID"
  | "OIDC_ISSUER_MISMATCH"
  | "OIDC_PKCE_UNSUPPORTED"
  | "OIDC_CALLBACK_INVALID"
  | "OIDC_STATE_MISMATCH"
  | "OIDC_ISS_MISSING"
  | "OIDC_ISS_MISMATCH"
  | "OIDC_AUTHORIZATION_ERROR"
  | "OIDC_TOKEN_ERROR"
  | "OIDC_ID_TOKEN_INVALID"
  | "OIDC_NONCE_MISMATCH"
  | "OIDC_USERINFO_MISMATCH"
  | "OIDC_CRYPTO_UNAVAILABLE"
  | "NO_SESSION"
  | "NETWORK_ERROR"
  | "INVALID_RESPONSE";

/**
 * Every failure of the OIDC client. An {@link AuthError} (so a `LumiError`).
 * `code` is stable; the provider's own `error` / `error_description` are in
 * `providerError` / `providerErrorDescription`, an ID-token rejection's
 * verifier code in `reason`.
 */
export class OidcError extends AuthError {
  public readonly providerError: string | undefined;
  public readonly providerErrorDescription: string | undefined;
  public readonly reason: string | undefined;

  constructor(
    code: OidcErrorCode,
    message: string,
    extra: { status?: number; providerError?: string; providerErrorDescription?: string; reason?: string; cause?: unknown } = {},
  ) {
    super(code, message, { status: extra.status, cause: extra.cause });
    this.name = "OidcError";
    this.providerError = extra.providerError;
    this.providerErrorDescription = extra.providerErrorDescription;
    this.reason = extra.reason;
  }
}

// ── helpers (no `URL`/`URLSearchParams` parsing: React Native's are partial) ──

const PENDING_TTL_MS = 10 * 60_000;
const MAX_PENDING = 5;
const REVOKE_TIMEOUT_MS = 5_000;
const ASYMMETRIC: readonly AsymmetricAlgorithm[] = ["ES256", "ES384", "ES512", "RS256", "RS384", "RS512", "PS256", "PS384", "PS512"];

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47 /* / */) end--;
  return value.slice(0, end);
}

function isAllowedEndpoint(value: unknown, allowHttp: boolean): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 2048) return false;
  const lower = value.toLowerCase();
  if (lower.startsWith("https://")) return true;
  if (!lower.startsWith("http://")) return false;
  if (allowHttp) return true;
  // Loopback only: compare the whole host, not a prefix, so neither
  // `localhost.evil.example` nor `localhost@evil.example` (userinfo) passes.
  const rest = lower.slice("http://".length);
  const end = rest.search(/[/?#\\]/);
  const authority = end === -1 ? rest : rest.slice(0, end);
  if (authority.includes("@")) return false;
  const host = authority.startsWith("[") ? authority.slice(0, authority.indexOf("]") + 1) : authority.split(":")[0]!;
  const port = authority.slice(host.length);
  if (port !== "" && !/^:\d{1,5}$/.test(port)) return false;
  return host === "localhost" || host === "127.0.0.1" || host === "[::1]";
}

export function encodeForm(params: Record<string, string | undefined>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(value)}`);
  }
  return parts.join("&");
}

function withQuery(endpoint: string, params: Record<string, string | undefined>): string {
  const hashAt = endpoint.indexOf("#");
  const bare = hashAt === -1 ? endpoint : endpoint.slice(0, hashAt);
  const sep = bare.includes("?") ? (bare.endsWith("?") || bare.endsWith("&") ? "" : "&") : "?";
  return `${bare}${sep}${encodeForm(params)}`;
}

function decodeComponent(value: string): string {
  try {
    return decodeURIComponent(value.split("+").join(" "));
  } catch {
    return value;
  }
}

/** Query and fragment parameters of a URL (first value wins). */
export function parseCallbackUrl(href: string): { query: Map<string, string>; fragment: Map<string, string> } {
  const parse = (part: string) => {
    const out = new Map<string, string>();
    for (const pair of part.split("&")) {
      if (!pair) continue;
      const eq = pair.indexOf("=");
      const key = decodeComponent(eq === -1 ? pair : pair.slice(0, eq));
      if (!out.has(key)) out.set(key, decodeComponent(eq === -1 ? "" : pair.slice(eq + 1)));
    }
    return out;
  };
  const hashAt = href.indexOf("#");
  const beforeHash = hashAt === -1 ? href : href.slice(0, hashAt);
  const fragment = hashAt === -1 ? "" : href.slice(hashAt + 1);
  const qAt = beforeHash.indexOf("?");
  return { query: parse(qAt === -1 ? "" : beforeHash.slice(qAt + 1)), fragment: parse(fragment) };
}

function defaultCrypto(): OidcCrypto | null {
  const c = (globalThis as { crypto?: { getRandomValues?: unknown; subtle?: { digest?: unknown } } }).crypto;
  if (!c || typeof c.getRandomValues !== "function") return null;
  const web = c as unknown as {
    getRandomValues(b: Uint8Array): Uint8Array;
    subtle?: { digest(a: string, d: Uint8Array): Promise<ArrayBuffer> };
  };
  return {
    getRandomValues: (bytes) => web.getRandomValues(bytes),
    digest: (algorithm, data) => {
      if (!web.subtle) return Promise.reject(new OidcError("OIDC_CRYPTO_UNAVAILABLE", "crypto.subtle is missing; pass `crypto`."));
      return web.subtle.digest(algorithm, data);
    },
  };
}

interface BrowserGlobals {
  window?: unknown;
  document?: unknown;
  location?: { href: string; assign(url: string): void };
  navigator?: { product?: string };
}
const g = () => globalThis as BrowserGlobals;
const isBrowser = () => typeof g().window !== "undefined" && typeof g().document !== "undefined";
const isReactNative = () => g().navigator?.product === "ReactNative";

interface Pending {
  state: string;
  nonce: string;
  codeVerifier: string;
  redirectUri: string;
  returnTo: string | null;
  createdAt: number;
}

interface Stored {
  v: 1;
  session: OidcSession;
}

interface TokenResponse {
  access_token: string;
  token_type: string;
  expires_in?: number;
  refresh_token?: string;
  id_token?: string;
  scope?: string;
}

function isTokenResponse(value: unknown): value is TokenResponse {
  const v = value as TokenResponse | null;
  return !!v && typeof v.access_token === "string" && v.access_token.length > 0 && typeof v.token_type === "string";
}

function sameSession(a: OidcSession | null, b: OidcSession | null): boolean {
  return (a?.refreshToken ?? null) === (b?.refreshToken ?? null) && (a?.accessToken ?? null) === (b?.accessToken ?? null);
}

function parseJson(text: string): unknown {
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function hashForAlg(alg: string): "SHA-256" | "SHA-384" | "SHA-512" | null {
  if (alg.endsWith("256")) return "SHA-256";
  if (alg.endsWith("384")) return "SHA-384";
  if (alg.endsWith("512")) return "SHA-512";
  return null;
}

// ── the client ───────────────────────────────────────────────────────────

export type OidcClient = ReturnType<typeof createOidcClient>;

export function createOidcClient(options: OidcClientOptions) {
  if (!options.issuer || !options.clientId || !options.redirectUri) {
    throw new TypeError("createOidcClient: issuer, clientId and redirectUri are required.");
  }
  const fetcher = options.fetcher ?? ((input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init));
  const storage = options.storage ?? defaultStorage();
  const storageKey = options.storageKey ?? `lumibase.oidc.${options.clientId}`;
  const pendingKey = `${storageKey}.pending`;
  const marginMs = Math.max(0, options.refreshMarginSeconds ?? 60) * 1000;
  const lock = options.lock ?? defaultLock;
  const now = options.now ?? Date.now;
  const autoRefresh = options.autoRefresh ?? (isBrowser() || isReactNative());
  const allowHttp = options.allowInsecureHttp === true;
  const skewSeconds = options.clockSkewSeconds ?? 120;
  const resourceOrigins = new Set((options.resourceOrigins ?? []).map((o) => trimTrailingSlashes(o).toLowerCase()));
  const cryptoImpl = options.crypto ?? defaultCrypto();

  let metadataPromise: Promise<OidcProviderMetadata> | null = null;
  let session: OidcSession | null = null;
  let status: OidcStatus = "loading";
  let state: OidcState = { status, session };
  let epoch = 0;
  let refreshing: Promise<OidcSession | null> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let refreshFailures = 0;
  let channel: SyncChannel | null = null;
  let closed = false;
  const listeners = new Set<OidcChangeListener>();
  const stateListeners = new Set<() => void>();
  let writeQueue: Promise<void> = Promise.resolve();

  function requireCrypto(): OidcCrypto {
    if (!cryptoImpl) {
      throw new OidcError("OIDC_CRYPTO_UNAVAILABLE", "No crypto.getRandomValues: pass `crypto` (React Native: a getRandomValues polyfill).");
    }
    return cryptoImpl;
  }

  const instanceId = (() => {
    try {
      return randomToken(9);
    } catch {
      return String(Math.random()).slice(2);
    }
  })();

  function randomToken(bytes = 32): string {
    const buf = new Uint8Array(new ArrayBuffer(bytes));
    requireCrypto().getRandomValues(buf);
    return bytesToBase64Url(buf);
  }

  async function digestB64(algorithm: "SHA-256" | "SHA-384" | "SHA-512", input: string, half = false): Promise<string> {
    const encoded = new TextEncoder().encode(input);
    const data = new Uint8Array(new ArrayBuffer(encoded.length));
    data.set(encoded);
    const out = new Uint8Array(await requireCrypto().digest(algorithm, data));
    return bytesToBase64Url(half ? out.slice(0, out.length / 2) : out);
  }

  // ── discovery ──

  function validateMetadata(raw: unknown): OidcProviderMetadata {
    const m = raw as OidcProviderMetadata | null;
    if (!m || typeof m !== "object") throw new OidcError("OIDC_DISCOVERY_INVALID", "The discovery document is not a JSON object.");
    if (m.issuer !== options.issuer) {
      throw new OidcError(
        "OIDC_ISSUER_MISMATCH",
        `The provider says its issuer is ${JSON.stringify(m.issuer)}, not ${JSON.stringify(options.issuer)}.`,
      );
    }
    for (const field of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
      if (!isAllowedEndpoint(m[field], allowHttp)) throw new OidcError("OIDC_DISCOVERY_INVALID", `Missing or insecure ${field}.`);
    }
    for (const field of ["userinfo_endpoint", "end_session_endpoint", "revocation_endpoint"] as const) {
      if (m[field] !== undefined && !isAllowedEndpoint(m[field], allowHttp)) {
        throw new OidcError("OIDC_DISCOVERY_INVALID", `Insecure ${field}.`);
      }
    }
    if (Array.isArray(m.response_types_supported) && !m.response_types_supported.includes("code")) {
      throw new OidcError("OIDC_DISCOVERY_INVALID", "The provider does not support the authorization code flow.");
    }
    if (Array.isArray(m.code_challenge_methods_supported) && !m.code_challenge_methods_supported.includes("S256")) {
      throw new OidcError("OIDC_PKCE_UNSUPPORTED", "The provider does not support PKCE with S256.");
    }
    return m;
  }

  function discover(): Promise<OidcProviderMetadata> {
    if (!metadataPromise) {
      metadataPromise = (async () => {
        if (options.metadata) return validateMetadata(options.metadata);
        const url = `${trimTrailingSlashes(options.issuer)}/.well-known/openid-configuration`;
        if (!isAllowedEndpoint(url, allowHttp)) throw new OidcError("OIDC_DISCOVERY_INVALID", "The issuer must be https.");
        let res: Response;
        try {
          res = await fetcher(url, { headers: { accept: "application/json" } });
        } catch (err) {
          throw new OidcError("OIDC_DISCOVERY_FAILED", "Could not reach the identity provider.", { cause: err });
        }
        if (!res.ok) throw new OidcError("OIDC_DISCOVERY_FAILED", `Discovery answered ${res.status}.`, { status: res.status });
        return validateMetadata(parseJson(await res.text()));
      })();
      // A failed discovery is retried on the next call.
      metadataPromise.catch(() => {
        metadataPromise = null;
      });
    }
    return metadataPromise;
  }

  function algorithmsFor(m: OidcProviderMetadata): AsymmetricAlgorithm[] {
    if (options.idTokenAlgorithms?.length) return options.idTokenAlgorithms;
    const advertised = Array.isArray(m.id_token_signing_alg_values_supported) ? m.id_token_signing_alg_values_supported : null;
    if (!advertised) return ["RS256"];
    const usable = ASYMMETRIC.filter((alg) => advertised.includes(alg));
    if (usable.length === 0) {
      throw new OidcError("OIDC_DISCOVERY_INVALID", "The provider signs ID tokens with no asymmetric algorithm this client accepts.");
    }
    return usable;
  }

  function scopeFor(m: OidcProviderMetadata): string {
    const requested =
      options.scope === undefined
        ? ["openid", "profile", "email", ...(m.scopes_supported?.includes("offline_access") ? ["offline_access"] : [])]
        : Array.isArray(options.scope)
          ? options.scope
          : options.scope.split(" ").filter(Boolean);
    return [...new Set(["openid", ...requested])].join(" ");
  }

  // ── ID token ──

  async function verifyIdToken(
    idToken: string,
    m: OidcProviderMetadata,
    expect: { nonce?: string; sub?: string; accessToken?: string },
  ): Promise<IdTokenClaims> {
    let claims: IdTokenClaims;
    try {
      claims = (await verifyAccessToken(idToken, {
        issuer: m.issuer,
        audience: options.clientId,
        jwksUrl: m.jwks_uri,
        algorithms: algorithmsFor(m),
        clockSkewSeconds: skewSeconds,
        fetcher: fetcher as typeof fetch,
        ...(options.jwksCache ? { cache: options.jwksCache } : {}),
        now,
      })) as IdTokenClaims;
    } catch (err) {
      if (err instanceof OidcError) throw err;
      const reason = err instanceof TokenVerificationError ? err.code : "TOKEN_MALFORMED";
      throw new OidcError("OIDC_ID_TOKEN_INVALID", `The ID token was rejected (${reason}).`, { reason, cause: err });
    }
    const invalid = (reason: string, message: string) => new OidcError("OIDC_ID_TOKEN_INVALID", message, { reason });
    if (typeof claims.sub !== "string" || claims.sub.length === 0) throw invalid("TOKEN_MALFORMED", "The ID token has no subject.");
    // OIDC Core 3.1.3.7: several audiences need `azp`, and `azp` must be this client.
    const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
    if (audiences.length > 1 && claims.azp === undefined) throw invalid("TOKEN_AUDIENCE_INVALID", "Several audiences and no azp.");
    if (claims.azp !== undefined && claims.azp !== options.clientId) throw invalid("TOKEN_AUDIENCE_INVALID", "azp is another client.");
    if (expect.nonce !== undefined && claims.nonce !== expect.nonce) {
      throw new OidcError("OIDC_NONCE_MISMATCH", "The ID token's nonce does not match this sign-in.");
    }
    if (expect.sub !== undefined && claims.sub !== expect.sub) {
      throw invalid("TOKEN_SUBJECT_CHANGED", "A refreshed ID token names another user.");
    }
    if (expect.accessToken !== undefined && claims.at_hash !== undefined) {
      const alg = decodeJwt(idToken).header.alg;
      const hash = typeof alg === "string" ? hashForAlg(alg) : null;
      if (!hash || (await digestB64(hash, expect.accessToken, true)) !== claims.at_hash) {
        throw invalid("TOKEN_AT_HASH_INVALID", "at_hash does not match the access token.");
      }
    }
    return claims;
  }

  // ── state & events ──

  function setState(next: OidcSession | null) {
    session = next;
    status = next ? "signed_in" : "signed_out";
    state = { status, session };
    for (const fn of stateListeners) fn();
    schedule();
  }

  function emit(event: OidcChangeEvent, value: OidcSession | null) {
    for (const fn of [...listeners]) {
      try {
        fn(event, value);
      } catch {
        /* a listener must not break the client */
      }
    }
  }

  async function readStored(): Promise<Stored | null | undefined> {
    try {
      const raw = await storage.getItem(storageKey);
      if (!raw) return null;
      const parsed = JSON.parse(raw) as Stored;
      if (parsed?.v !== 1 || !parsed.session?.accessToken || !parsed.session.idToken || !parsed.session.claims?.sub) return null;
      return parsed;
    } catch {
      return undefined;
    }
  }

  function persist(next: OidcSession | null): Promise<void> {
    const value = next ? JSON.stringify({ v: 1, session: next } satisfies Stored) : null;
    writeQueue = writeQueue
      .then(async () => {
        if (value === null) await storage.removeItem(storageKey);
        else await storage.setItem(storageKey, value);
      })
      .catch(() => {});
    return writeQueue;
  }

  function broadcast(message: SyncMessage) {
    channel?.post(message);
  }

  async function adopt(next: OidcSession, event: "SIGNED_IN" | "TOKEN_REFRESHED"): Promise<OidcSession> {
    if (event !== "TOKEN_REFRESHED") epoch += 1;
    setState(next);
    await persist(next);
    broadcast({ type: "session", from: instanceId, event, value: JSON.stringify({ v: 1, session: next } satisfies Stored) });
    emit(event, next);
    return next;
  }

  async function drop(notify = true): Promise<void> {
    const had = session !== null;
    epoch += 1;
    setState(null);
    await persist(null);
    if (notify) broadcast({ type: "signed_out", from: instanceId });
    if (had) emit("SIGNED_OUT", null);
  }

  function adoptExternal(stored: Stored | null, event?: "SIGNED_IN" | "TOKEN_REFRESHED" | "USER_UPDATED") {
    if (closed) return;
    const next = stored?.session ?? null;
    if (sameSession(session, next)) return;
    const wasUser = session?.claims.sub ?? null;
    const rotation = next !== null && wasUser !== null && wasUser === next.claims.sub && event !== "SIGNED_IN";
    if (!rotation) epoch += 1;
    setState(next);
    if (!next) emit("SIGNED_OUT", null);
    else emit(rotation ? "TOKEN_REFRESHED" : "SIGNED_IN", next);
  }

  // ── token endpoint ──

  async function tokenRequest(
    m: OidcProviderMetadata,
    params: Record<string, string | undefined>,
  ): Promise<{ ok: true; body: TokenResponse } | { ok: false; status: number; error: string; description?: string }> {
    let res: Response;
    try {
      res = await fetcher(m.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: encodeForm({ ...params, client_id: options.clientId }),
      });
    } catch (err) {
      throw new OidcError("NETWORK_ERROR", "Could not reach the identity provider.", { cause: err });
    }
    const body = parseJson(await res.text()) as { error?: unknown; error_description?: unknown } | null;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        error: typeof body?.error === "string" ? body.error : "server_error",
        ...(typeof body?.error_description === "string" ? { description: body.error_description } : {}),
      };
    }
    if (!isTokenResponse(body)) throw new OidcError("INVALID_RESPONSE", "The token endpoint answered without an access token.");
    if (body.token_type.toLowerCase() !== "bearer") {
      throw new OidcError("INVALID_RESPONSE", `Unsupported token type ${body.token_type}.`);
    }
    return { ok: true, body };
  }

  function expiresAtFrom(body: TokenResponse): number | null {
    return typeof body.expires_in === "number" && Number.isFinite(body.expires_in) && body.expires_in > 0
      ? now() + body.expires_in * 1000
      : null;
  }

  // ── refresh ──

  function isExpiring(s: OidcSession, margin = marginMs): boolean {
    return s.expiresAt !== null && now() >= s.expiresAt - margin;
  }

  /** Best effort, and bounded: a provider that never answers must not hold up a sign-out. */
  async function revoke(m: OidcProviderMetadata, token: string, hint: "refresh_token" | "access_token"): Promise<void> {
    if (!m.revocation_endpoint) return;
    const abort = typeof AbortController === "function" ? new AbortController() : null;
    let timeout: ReturnType<typeof setTimeout> | undefined;
    const giveUp = new Promise<void>((resolve) => {
      timeout = setTimeout(() => {
        abort?.abort();
        resolve();
      }, REVOKE_TIMEOUT_MS);
    });
    const request = fetcher(m.revocation_endpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: encodeForm({ token, token_type_hint: hint, client_id: options.clientId }),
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

  async function refreshInternal(force = false): Promise<OidcSession | null> {
    await ready;
    if (refreshing) return refreshing;
    const startEpoch = epoch;
    const run = lock(`lumibase-oidc-refresh:${storageKey}`, async (): Promise<OidcSession | null> => {
      if (epoch !== startEpoch) return session;
      const stored = await readStored();
      if (stored === null && session && storage.shared) {
        adoptExternal(null);
        return null;
      }
      if (stored && !sameSession(stored.session, session)) adoptExternal(stored, "TOKEN_REFRESHED");
      const current = session;
      if (!current) return null;
      if (!force && !isExpiring(current)) return current;
      const refreshEpoch = epoch;
      if (!current.refreshToken) {
        // Nothing to refresh with: the session ends with its access token.
        if (isExpiring(current, 0)) await drop();
        return session;
      }
      const m = await discover();
      const out = await tokenRequest(m, { grant_type: "refresh_token", refresh_token: current.refreshToken });
      if (!out.ok) {
        if (out.error === "invalid_grant" || out.status === 401) {
          const again = await readStored();
          if (again && again.session.refreshToken !== current.refreshToken) {
            adoptExternal(again, "TOKEN_REFRESHED");
            return session;
          }
          if (epoch === refreshEpoch) await drop();
          return null;
        }
        throw new OidcError("OIDC_TOKEN_ERROR", `Refresh failed (${out.error}).`, {
          status: out.status,
          providerError: out.error,
          providerErrorDescription: out.description,
        });
      }
      const body = out.body;
      const nextRefresh = body.refresh_token ?? current.refreshToken;
      if (epoch !== refreshEpoch) {
        if (body.refresh_token) void revoke(m, body.refresh_token, "refresh_token");
        return session;
      }
      let claims = current.claims;
      let idToken = current.idToken;
      if (body.id_token) {
        claims = await verifyIdToken(body.id_token, m, { sub: current.claims.sub, accessToken: body.access_token });
        idToken = body.id_token;
      }
      return adopt(
        {
          accessToken: body.access_token,
          tokenType: body.token_type,
          refreshToken: nextRefresh,
          idToken,
          expiresAt: expiresAtFrom(body),
          scope: body.scope ?? current.scope,
          claims,
        },
        "TOKEN_REFRESHED",
      );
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
    if (!autoRefresh || closed || !session || session.expiresAt === null || !session.refreshToken) return;
    // A little jitter so tabs on one timer do not all reach for the lock at once.
    // ADDED to the due time, so the timer fires inside the margin: firing before
    // it would find nothing to refresh and leave no timer armed.
    const jitter = Math.floor(Math.random() * Math.min(5000, marginMs / 2));
    const delay = Math.max(retryAfterMs, session.expiresAt - marginMs - now() + jitter);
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
    setState(stored?.session ?? null);
    if (options.crossTab ?? isBrowser()) {
      channel = openSyncChannel(
        `lumibase-oidc:${storageKey}`,
        {
          storageKey,
          onMessage: (message) => {
            if (message.from === instanceId) return;
            if (message.type === "signed_out") adoptExternal(null);
            else {
              try {
                adoptExternal(JSON.parse(message.value) as Stored, message.event);
              } catch {
                /* malformed */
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

  // ── pending sign-ins ──

  async function readPending(): Promise<Record<string, Pending>> {
    try {
      const raw = await storage.getItem(pendingKey);
      const parsed = raw ? (JSON.parse(raw) as unknown) : null;
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, Pending>) : {};
    } catch {
      return {};
    }
  }

  async function writePending(all: Record<string, Pending>): Promise<void> {
    const t = now();
    const kept = Object.values(all)
      .filter((p) => p && typeof p.createdAt === "number" && t - p.createdAt < PENDING_TTL_MS)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, MAX_PENDING);
    if (kept.length === 0) await storage.removeItem(pendingKey);
    else await storage.setItem(pendingKey, JSON.stringify(Object.fromEntries(kept.map((p) => [p.state, p]))));
  }

  /** Remove and return the pending sign-in for `stateParam` (single use). */
  async function takePending(stateParam: string | undefined): Promise<Pending | null> {
    const all = await readPending();
    const found = stateParam !== undefined && Object.prototype.hasOwnProperty.call(all, stateParam) ? all[stateParam] : undefined;
    if (found) delete all[stateParam!];
    await writePending(all);
    if (!found || now() - found.createdAt >= PENDING_TTL_MS) return null;
    return found;
  }

  async function open(url: string, context: OidcOpenUrlContext): Promise<void | string | null> {
    if (options.openUrl) return options.openUrl(url, context);
    if (isBrowser()) g().location?.assign(url);
    return undefined;
  }

  // ── public API ──

  /** Build the authorization URL and remember the attempt (no navigation). */
  async function createSignInUrl(input: OidcSignInOptions = {}): Promise<{ url: string; state: string }> {
    const m = await discover();
    const codeVerifier = randomToken(48);
    const stateValue = randomToken(24);
    const nonce = randomToken(24);
    const redirectUri = input.redirectUri ?? options.redirectUri;
    const pending: Pending = {
      state: stateValue,
      nonce,
      codeVerifier,
      redirectUri,
      returnTo: input.returnTo ?? null,
      createdAt: now(),
    };
    const all = await readPending();
    all[stateValue] = pending;
    await writePending(all);
    const prompt =
      input.prompt === "create" && Array.isArray(m.prompt_values_supported) && !m.prompt_values_supported.includes("create")
        ? undefined
        : input.prompt;
    const url = withQuery(m.authorization_endpoint, {
      ...options.authorizationParams,
      ...input.params,
      response_type: "code",
      client_id: options.clientId,
      redirect_uri: redirectUri,
      scope: scopeFor(m),
      state: stateValue,
      nonce,
      code_challenge: await digestB64("SHA-256", codeVerifier),
      code_challenge_method: "S256",
      ...(prompt ? { prompt } : {}),
      ...(input.loginHint ? { login_hint: input.loginHint } : {}),
    });
    return { url, state: stateValue };
  }

  async function signInWith(input: OidcSignInOptions): Promise<OidcSignInResult> {
    const { url, state: stateValue } = await createSignInUrl(input);
    const returned = await open(url, { kind: "sign_in", returnUrl: input.redirectUri ?? options.redirectUri });
    if (returned === null) {
      await takePending(stateValue);
      return { status: "cancelled" };
    }
    if (typeof returned === "string") return handleRedirectCallback(returned);
    return { status: "redirected", url };
  }

  /**
   * Finish a sign-in on the redirect page: checks `state`, `iss`, redeems the
   * code with the PKCE verifier and verifies the ID token. Pass the URL the
   * provider redirected to (default: the current page).
   */
  async function handleRedirectCallback(url?: string): Promise<Extract<OidcSignInResult, { status: "signed_in" }>> {
    const href = url ?? (isBrowser() ? g().location?.href : undefined);
    if (!href) throw new OidcError("OIDC_CALLBACK_INVALID", "Pass the callback URL.");
    const { query, fragment } = parseCallbackUrl(href);
    if (fragment.has("access_token") || fragment.has("id_token") || fragment.has("code")) {
      throw new OidcError("OIDC_CALLBACK_INVALID", "Tokens or codes in the URL fragment: only the code flow with a query response is supported.");
    }
    const pending = await takePending(query.get("state"));
    if (!pending) {
      throw new OidcError("OIDC_STATE_MISMATCH", "This sign-in was not started here, was already used, or has expired. Start over.");
    }
    const m = await discover();
    // RFC 9207: the response names its issuer; a mix-up attack names another.
    const iss = query.get("iss");
    if (iss !== undefined && iss !== m.issuer) throw new OidcError("OIDC_ISS_MISMATCH", "The response came from another issuer.");
    if (iss === undefined && m.authorization_response_iss_parameter_supported === true) {
      throw new OidcError("OIDC_ISS_MISSING", "The provider promises an iss parameter and this response has none.");
    }
    const error = query.get("error");
    if (error !== undefined) {
      const description = query.get("error_description");
      throw new OidcError("OIDC_AUTHORIZATION_ERROR", description ? `Sign-in failed: ${description}` : `Sign-in failed (${error}).`, {
        providerError: error,
        ...(description !== undefined ? { providerErrorDescription: description } : {}),
      });
    }
    const code = query.get("code");
    if (!code) throw new OidcError("OIDC_CALLBACK_INVALID", "The callback URL has no code.");

    const out = await tokenRequest(m, {
      grant_type: "authorization_code",
      code,
      redirect_uri: pending.redirectUri,
      code_verifier: pending.codeVerifier,
    });
    if (!out.ok) {
      throw new OidcError("OIDC_TOKEN_ERROR", out.description ?? `The code could not be redeemed (${out.error}).`, {
        status: out.status,
        providerError: out.error,
        providerErrorDescription: out.description,
      });
    }
    const body = out.body;
    if (!body.id_token) throw new OidcError("OIDC_ID_TOKEN_INVALID", "The provider returned no ID token.", { reason: "TOKEN_MISSING" });
    const claims = await verifyIdToken(body.id_token, m, { nonce: pending.nonce, accessToken: body.access_token });
    await ready;
    const next = await adopt(
      {
        accessToken: body.access_token,
        tokenType: body.token_type,
        refreshToken: body.refresh_token ?? null,
        idToken: body.id_token,
        expiresAt: expiresAtFrom(body),
        scope: body.scope ?? null,
        claims,
      },
      "SIGNED_IN",
    );
    return { status: "signed_in", session: next, returnTo: pending.returnTo };
  }

  async function getSession(): Promise<OidcSession | null> {
    await ready;
    if (!session) return null;
    if (isExpiring(session)) {
      try {
        return await refreshInternal();
      } catch (err) {
        const s = session as OidcSession | null;
        if (s && !isExpiring(s, 0)) return s;
        throw err;
      }
    }
    return session;
  }

  async function getAccessToken(): Promise<string | null> {
    return (await getSession())?.accessToken ?? null;
  }

  function originOf(href: string): string {
    const schemeEnd = href.indexOf("://");
    if (schemeEnd === -1) return "";
    const rest = href.slice(schemeEnd + 3);
    const end = rest.search(/[/?#]/);
    return `${href.slice(0, schemeEnd + 3)}${end === -1 ? rest : rest.slice(0, end)}`.toLowerCase();
  }

  /** `fetch` that adds the access token for `resourceOrigins` only, refreshing once on a 401. */
  async function authFetch(input: string | URL | Request, init: RequestInit = {}): Promise<Response> {
    const request = new Request(input, init);
    if (!resourceOrigins.has(originOf(request.url))) return fetcher(request);
    const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
    const send = (token: string | null) => {
      const headers = new Headers(request.headers);
      if (token && !headers.has("authorization")) headers.set("authorization", `Bearer ${token}`);
      return fetcher(request.url, { method: request.method, headers, body, signal: request.signal, credentials: request.credentials });
    };
    const token = await getAccessToken();
    const res = await send(token);
    if (res.status === 401 && token) {
      const next = await refreshInternal(true).catch(() => null);
      if (next && next.accessToken !== token) return send(next.accessToken);
    }
    return res;
  }

  return {
    /** Resolves once the stored session has been loaded. */
    ready,
    getState: (): OidcState => state,
    subscribe(fn: () => void): () => void {
      stateListeners.add(fn);
      return () => stateListeners.delete(fn);
    },
    onAuthStateChange(fn: OidcChangeListener): () => void {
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
    /** The provider's validated metadata (fetched once). */
    discover,
    /** The authorization URL for a sign-in, remembered for the callback. Does not navigate. */
    createSignInUrl,
    /** Go to the hosted login page. */
    signIn: (input: OidcSignInOptions = {}) => signInWith(input),
    /** Go to the hosted sign-up page (`prompt=create` where the provider supports it). */
    signUp: (input: OidcSignInOptions = {}) => signInWith({ ...input, prompt: input.prompt ?? "create" }),
    handleRedirectCallback,
    /** `true` when `url` (default: the current page) looks like an authorization response. */
    isRedirectCallback(url?: string): boolean {
      const href = url ?? (isBrowser() ? g().location?.href : undefined);
      if (!href) return false;
      const { query } = parseCallbackUrl(href);
      return query.has("state") && (query.has("code") || query.has("error"));
    },
    getSession,
    getAccessToken,
    /** Verified ID-token claims of the current session, or `null`. */
    getClaims: (): IdTokenClaims | null => session?.claims ?? null,
    /** Refresh now (single-flight). Resolves `null` if the session ended. */
    refreshSession: () => refreshInternal(true),
    /** The provider's UserInfo (its `sub` must match the ID token's). */
    async getUser(): Promise<Record<string, unknown> & { sub: string }> {
      const m = await discover();
      if (!m.userinfo_endpoint) throw new OidcError("INVALID_RESPONSE", "The provider has no userinfo_endpoint.");
      const ask = async (token: string) => {
        try {
          return await fetcher(m.userinfo_endpoint!, { headers: { authorization: `Bearer ${token}`, accept: "application/json" } });
        } catch (err) {
          throw new OidcError("NETWORK_ERROR", "Could not reach the identity provider.", { cause: err });
        }
      };
      const token = await getAccessToken();
      if (!token || !session) throw new OidcError("NO_SESSION", "Sign in first.", { status: 401 });
      let res = await ask(token);
      if (res.status === 401) {
        const next = await refreshInternal(true);
        if (!next) throw new OidcError("NO_SESSION", "The session has ended.", { status: 401 });
        res = await ask(next.accessToken);
      }
      if (!res.ok) throw new OidcError("INVALID_RESPONSE", `UserInfo answered ${res.status}.`, { status: res.status });
      const info = parseJson(await res.text()) as (Record<string, unknown> & { sub?: unknown }) | null;
      if (!info || info.sub !== session?.claims.sub) {
        throw new OidcError("OIDC_USERINFO_MISMATCH", "UserInfo describes another user.");
      }
      return info as Record<string, unknown> & { sub: string };
    },
    /**
     * Sign out: drop the local session, revoke the latest refresh token (when
     * the provider can; waits at most 5 s), then end the provider's session
     * with RP-initiated logout when it advertises `end_session_endpoint`. Resolves with that URL (or
     * `null`); in a browser it navigates there.
     */
    async signOut(input: OidcSignOutOptions = {}): Promise<{ url: string | null }> {
      await ready;
      if (refreshing) await refreshing.catch(() => null);
      let m: OidcProviderMetadata | null = null;
      try {
        m = await discover();
      } catch {
        m = null;
      }
      // Under the refresh lock, and after a storage re-read: another tab may
      // have rotated the refresh token without this one hearing of it (no
      // broadcast, no Web Locks). Revoking the stale token would leave the
      // current one alive at the provider after the user signed out.
      const current = await lock(`lumibase-oidc-refresh:${storageKey}`, async () => {
        const stored = await readStored();
        if (stored && session && stored.session.claims.sub === session.claims.sub && !sameSession(stored.session, session)) {
          adoptExternal(stored, "TOKEN_REFRESHED");
        }
        const latest = session;
        // Signed out on this device first: a slow or unreachable provider
        // must not leave the session in storage (a shared computer).
        await drop();
        if (m && latest?.refreshToken && input.revoke !== false) await revoke(m, latest.refreshToken, "refresh_token");
        return latest;
      });
      if (!m || !current || input.endProviderSession === false || !m.end_session_endpoint) return { url: null };
      const postLogout = input.postLogoutRedirectUri ?? options.postLogoutRedirectUri;
      const url = withQuery(m.end_session_endpoint, {
        id_token_hint: current.idToken,
        client_id: options.clientId,
        ...(postLogout ? { post_logout_redirect_uri: postLogout, state: randomToken(16) } : {}),
      });
      await open(url, { kind: "sign_out", returnUrl: postLogout });
      return { url };
    },
    fetch: (input: string | URL | Request, init?: RequestInit) => authFetch(input, init),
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
