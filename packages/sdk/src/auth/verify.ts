/**
 * Server-side verification of LumiBase session access tokens against the
 * deployment's published JWK Set (`/.well-known/jwks.json`).
 *
 * WebCrypto only (`crypto.subtle`), no Node built-ins, so the same code runs in
 * Node ≥ 18, Cloudflare Workers, Vercel Edge / Next.js middleware, Deno and Bun.
 *
 * What it guarantees:
 *
 * - The algorithm is pinned by the caller (default `ES256`, what the CMS
 *   signs). `none` and every HMAC algorithm (`HS*`) are refused outright, even
 *   if listed: a verifier holding only public keys must never treat one as a
 *   shared secret (the classic RS/ES → HS confusion).
 * - The key is chosen by `kid` and must agree with the token's `alg` (its own
 *   `alg`, `kty`, `crv`, and `use: "sig"` when present).
 * - Keys are cached per JWKS URL (bounded). An unknown `kid` triggers ONE
 *   refetch, at most once per `refetchCooldownMs`, so a flood of tokens with
 *   random `kid`s cannot turn into a flood of requests to the CMS.
 * - `iss` must equal `issuer`, `aud` must contain `audience`, `exp` is
 *   required, `nbf`/`iat` are honoured; clock skew is capped at 5 minutes.
 *
 * Note: a deployment publishes keys only once `TOKEN_SIGNING_ACTIVE_KEY_ID`
 * is set; until then sessions are HS256 and the JWKS answers 404. Such tokens
 * cannot be verified here — ask the CMS (`GET /api/v1/auth/me`) instead.
 */

import { decodeJwt, type JwtClaims, type JwtHeader } from "./encoding";

export type AsymmetricAlgorithm =
  | "ES256"
  | "ES384"
  | "ES512"
  | "RS256"
  | "RS384"
  | "RS512"
  | "PS256"
  | "PS384"
  | "PS512";

export type TokenVerificationErrorCode =
  | "TOKEN_MALFORMED"
  | "TOKEN_ALG_NOT_ALLOWED"
  | "TOKEN_KID_UNKNOWN"
  | "TOKEN_SIGNATURE_INVALID"
  | "TOKEN_EXPIRED"
  | "TOKEN_NOT_YET_VALID"
  | "TOKEN_ISSUER_INVALID"
  | "TOKEN_AUDIENCE_INVALID"
  | "JWKS_UNAVAILABLE"
  | "VERIFIER_MISCONFIGURED";

export class TokenVerificationError extends Error {
  constructor(
    public readonly code: TokenVerificationErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "TokenVerificationError";
  }
}

/** The claims a LumiBase session access token carries. */
export interface AccessTokenClaims extends JwtClaims {
  userId?: string;
  email?: string;
  roles?: string[];
  siteId?: string;
  /** Session id (refresh-token family). */
  sid?: string;
  tokenVersion?: number;
  /** Authentication methods, e.g. `["pwd"]`, `["fed"]`, `["email_otp"]`. */
  amr?: string[];
  tfaVerified?: boolean;
}

export interface VerifyAccessTokenOptions {
  /** Expected `iss`: the CMS's `LUMIBASE_PUBLIC_URL` origin, e.g. `https://cms.example.com`. */
  issuer: string | string[];
  /** Expected audience: `frontend` for app end users, `studio` for staff. */
  audience: string | string[];
  /** Usually `${cmsUrl}/.well-known/jwks.json`. */
  jwksUrl: string | URL;
  /** Accepted algorithms. Default `["ES256"]`. `none` and `HS*` are rejected. */
  algorithms?: AsymmetricAlgorithm[];
  /** Allowed clock difference in seconds for `exp`/`nbf`/`iat`. Default 30, capped at 300. */
  clockSkewSeconds?: number;
  /** Reject tokens issued longer ago than this many seconds (needs `iat`). */
  maxTokenAgeSeconds?: number;
  /** Override fetch (tests, custom agents). */
  fetcher?: typeof fetch;
  /** Use a specific cache instead of the shared one. */
  cache?: JwksCache;
  /** Current time in ms (tests). */
  now?: () => number;
}

const DEFAULT_ALGORITHMS: AsymmetricAlgorithm[] = ["ES256"];
const MAX_SKEW_SECONDS = 300;
const DEFAULT_SKEW_SECONDS = 30;

// WebCrypto shapes spelled structurally: the core compiles without `lib: ["DOM"]`.
interface ImportParams {
  name: string;
  namedCurve?: string;
  hash?: string;
}
interface VerifyParams {
  name: string;
  hash?: string;
  saltLength?: number;
}
/** An imported public key (a WebCrypto `CryptoKey`). */
export type VerificationKey = object;
interface Subtle {
  importKey(format: "jwk", keyData: object, algorithm: ImportParams, extractable: boolean, usages: string[]): Promise<VerificationKey>;
  verify(algorithm: VerifyParams, key: VerificationKey, signature: Uint8Array, data: Uint8Array): Promise<boolean>;
}
const subtle = (): Subtle => (globalThis as unknown as { crypto: { subtle: Subtle } }).crypto.subtle;

interface AlgSpec {
  kty: "EC" | "RSA";
  crv?: string;
  import: ImportParams;
  verify: VerifyParams;
}

const ALGORITHMS: Record<AsymmetricAlgorithm, AlgSpec> = {
  ES256: { kty: "EC", crv: "P-256", import: { name: "ECDSA", namedCurve: "P-256" }, verify: { name: "ECDSA", hash: "SHA-256" } },
  ES384: { kty: "EC", crv: "P-384", import: { name: "ECDSA", namedCurve: "P-384" }, verify: { name: "ECDSA", hash: "SHA-384" } },
  ES512: { kty: "EC", crv: "P-521", import: { name: "ECDSA", namedCurve: "P-521" }, verify: { name: "ECDSA", hash: "SHA-512" } },
  RS256: { kty: "RSA", import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  RS384: { kty: "RSA", import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-384" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  RS512: { kty: "RSA", import: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-512" }, verify: { name: "RSASSA-PKCS1-v1_5" } },
  PS256: { kty: "RSA", import: { name: "RSA-PSS", hash: "SHA-256" }, verify: { name: "RSA-PSS", saltLength: 32 } },
  PS384: { kty: "RSA", import: { name: "RSA-PSS", hash: "SHA-384" }, verify: { name: "RSA-PSS", saltLength: 48 } },
  PS512: { kty: "RSA", import: { name: "RSA-PSS", hash: "SHA-512" }, verify: { name: "RSA-PSS", saltLength: 64 } },
};

function isAsymmetric(alg: unknown): alg is AsymmetricAlgorithm {
  return typeof alg === "string" && Object.prototype.hasOwnProperty.call(ALGORITHMS, alg);
}

// ── JWKS cache ───────────────────────────────────────────────────────────

export interface Jwk {
  kty?: string;
  kid?: string;
  alg?: string;
  use?: string;
  crv?: string;
  key_ops?: string[];
  [key: string]: unknown;
}

export interface JwksCacheOptions {
  /** Distinct JWKS URLs kept (least recently used evicted). Default 8. */
  maxSets?: number;
  /** Keys kept per set; extra keys in a document are ignored. Default 16. */
  maxKeysPerSet?: number;
  /** Minimum gap between two fetches of one URL. Default 30 000 ms. */
  refetchCooldownMs?: number;
  /** Freshness when the response sends no `max-age`. Default 300 s; clamped to 60 s – 24 h. */
  defaultMaxAgeSeconds?: number;
}

interface KeySet {
  keys: Map<string, Jwk>;
  imported: Map<string, Promise<VerificationKey>>;
  fetchedAt: number;
  expiresAt: number;
  inflight: Promise<void> | null;
  lastAttemptAt: number;
}

/**
 * JWKS documents cached by URL, keys looked up by `kid`. Bounded in both
 * directions; refetches are single-flight and rate limited.
 */
export class JwksCache {
  private readonly sets = new Map<string, KeySet>();
  private readonly maxSets: number;
  private readonly maxKeysPerSet: number;
  private readonly cooldownMs: number;
  private readonly defaultMaxAge: number;

  constructor(options: JwksCacheOptions = {}) {
    this.maxSets = Math.max(1, options.maxSets ?? 8);
    this.maxKeysPerSet = Math.max(1, options.maxKeysPerSet ?? 16);
    this.cooldownMs = Math.max(0, options.refetchCooldownMs ?? 30_000);
    this.defaultMaxAge = options.defaultMaxAgeSeconds ?? 300;
  }

  /** Drop everything (tests, key rotation drills). */
  clear(): void {
    this.sets.clear();
  }

  /** @internal */
  async getKey(url: string, kid: string, spec: { alg: AsymmetricAlgorithm }, fetcher: typeof fetch, now: number): Promise<VerificationKey> {
    let set = this.touch(url);
    if (!set || now >= set.expiresAt) {
      // Stale or missing: refresh (rate limited; a stale set keeps serving if the fetch is refused).
      await this.refresh(url, fetcher, now);
      set = this.touch(url);
    }
    if (set && !set.keys.has(kid)) {
      // Unknown kid: maybe a key rotated in since we fetched. One refetch, rate limited.
      await this.refresh(url, fetcher, now);
      set = this.touch(url);
    }
    const jwk = set?.keys.get(kid);
    if (!set || !jwk) {
      if (!set || set.keys.size === 0) {
        throw new TokenVerificationError("JWKS_UNAVAILABLE", "No signing keys could be loaded from the JWKS endpoint.");
      }
      throw new TokenVerificationError("TOKEN_KID_UNKNOWN", "The token was signed with a key this JWKS does not publish.");
    }
    return this.importKey(set, kid, jwk, spec.alg);
  }

  private touch(url: string): KeySet | undefined {
    const set = this.sets.get(url);
    if (set) {
      // LRU: re-insert to mark as most recently used.
      this.sets.delete(url);
      this.sets.set(url, set);
    }
    return set;
  }

  private async refresh(url: string, fetcher: typeof fetch, now: number): Promise<void> {
    let set = this.sets.get(url);
    if (set?.inflight) return set.inflight;
    if (set && now - set.lastAttemptAt < this.cooldownMs) return;
    if (!set) {
      set = { keys: new Map(), imported: new Map(), fetchedAt: 0, expiresAt: 0, inflight: null, lastAttemptAt: 0 };
      this.sets.set(url, set);
      while (this.sets.size > this.maxSets) {
        const oldest = this.sets.keys().next().value as string;
        this.sets.delete(oldest);
      }
    }
    const target = set;
    target.lastAttemptAt = now;
    target.inflight = (async () => {
      try {
        const res = await fetcher(url, { headers: { accept: "application/json" } });
        if (!res.ok) return;
        const body = (await res.json()) as { keys?: unknown };
        if (!body || !Array.isArray(body.keys)) return;
        const keys = new Map<string, Jwk>();
        for (const raw of body.keys) {
          if (keys.size >= this.maxKeysPerSet) break;
          if (!raw || typeof raw !== "object") continue;
          const jwk = raw as Jwk;
          if (typeof jwk.kid !== "string" || jwk.kid.length === 0 || jwk.kid.length > 256) continue;
          // Public halves only: a JWKS that leaks a private key is misconfigured, skip that key.
          if ("d" in jwk || jwk.kty === "oct") continue;
          keys.set(jwk.kid, jwk);
        }
        const previous = target.imported;
        target.keys = keys;
        // Keep already imported CryptoKeys for kids that are still published.
        target.imported = new Map([...previous].filter(([kid]) => keys.has(kid)));
        target.fetchedAt = now;
        target.expiresAt = now + this.maxAgeMs(res.headers.get("cache-control"));
      } catch {
        // Network error: keep serving what we have until it expires.
      } finally {
        target.inflight = null;
      }
    })();
    return target.inflight;
  }

  private maxAgeMs(cacheControl: string | null): number {
    const match = cacheControl ? /(?:^|,)\s*max-age=(\d+)/i.exec(cacheControl) : null;
    const seconds = match ? Number(match[1]) : this.defaultMaxAge;
    return Math.min(Math.max(seconds, 60), 86_400) * 1000;
  }

  private importKey(set: KeySet, kid: string, jwk: Jwk, alg: AsymmetricAlgorithm): Promise<VerificationKey> {
    const spec = ALGORITHMS[alg];
    if (jwk.alg !== undefined && jwk.alg !== alg) {
      throw new TokenVerificationError("TOKEN_ALG_NOT_ALLOWED", `Key ${kid} is for ${String(jwk.alg)}, the token says ${alg}.`);
    }
    if (jwk.use !== undefined && jwk.use !== "sig") {
      throw new TokenVerificationError("TOKEN_ALG_NOT_ALLOWED", `Key ${kid} is not a signing key.`);
    }
    if (jwk.kty !== spec.kty || (spec.crv !== undefined && jwk.crv !== spec.crv)) {
      throw new TokenVerificationError("TOKEN_ALG_NOT_ALLOWED", `Key ${kid} does not fit ${alg}.`);
    }
    const cacheKey = `${kid}\u0000${alg}`;
    let imported = set.imported.get(cacheKey);
    if (!imported) {
      // Strip fields WebCrypto might reject for a verify-only public key.
      const { key_ops: _ops, use: _use, alg: _alg, ...material } = jwk;
      imported = subtle().importKey("jwk", material, spec.import, false, ["verify"]);
      imported.catch(() => set.imported.delete(cacheKey));
      set.imported.set(cacheKey, imported);
    }
    return imported.catch(() => {
      throw new TokenVerificationError("JWKS_UNAVAILABLE", `Key ${kid} could not be imported.`);
    });
  }
}

const sharedCache = new JwksCache();

// ── verification ─────────────────────────────────────────────────────────

function asList(value: string | string[]): string[] {
  return Array.isArray(value) ? value : [value];
}

function checkOptions(options: VerifyAccessTokenOptions): AsymmetricAlgorithm[] {
  const algorithms = options.algorithms ?? DEFAULT_ALGORITHMS;
  if (algorithms.length === 0) {
    throw new TokenVerificationError("VERIFIER_MISCONFIGURED", "algorithms must name at least one algorithm.");
  }
  for (const alg of algorithms as string[]) {
    if (!isAsymmetric(alg)) {
      // Refuse loudly: `none` or `HS256` here is a bug, not a preference.
      throw new TokenVerificationError("VERIFIER_MISCONFIGURED", `Algorithm ${alg} is not allowed for JWKS verification.`);
    }
  }
  if (asList(options.issuer).filter(Boolean).length === 0) {
    throw new TokenVerificationError("VERIFIER_MISCONFIGURED", "issuer is required.");
  }
  if (asList(options.audience).filter(Boolean).length === 0) {
    throw new TokenVerificationError("VERIFIER_MISCONFIGURED", "audience is required.");
  }
  return algorithms;
}

function isNumericDate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/**
 * Verify a LumiBase access token and return its claims. Throws
 * {@link TokenVerificationError} (with a `code`) when the token is not acceptable.
 *
 * ```ts
 * const claims = await verifyAccessToken(token, {
 *   issuer: "https://cms.example.com",
 *   audience: "frontend",
 *   jwksUrl: "https://cms.example.com/.well-known/jwks.json",
 * });
 * ```
 */
export async function verifyAccessToken(token: string, options: VerifyAccessTokenOptions): Promise<AccessTokenClaims> {
  const algorithms = checkOptions(options);
  const now = (options.now ?? Date.now)();
  const skew = Math.min(Math.max(options.clockSkewSeconds ?? DEFAULT_SKEW_SECONDS, 0), MAX_SKEW_SECONDS);
  const fetcher = options.fetcher ?? globalThis.fetch;
  const cache = options.cache ?? sharedCache;

  let header: JwtHeader;
  let claims: JwtClaims;
  let signingInput: string;
  let signature: Uint8Array<ArrayBuffer>;
  try {
    ({ header, claims, signingInput, signature } = decodeJwt(token));
  } catch {
    throw new TokenVerificationError("TOKEN_MALFORMED", "The token is not a well-formed JWS.");
  }
  // `crit` names extensions we would have to understand; we understand none.
  if (header.crit !== undefined) throw new TokenVerificationError("TOKEN_MALFORMED", "Unsupported critical header.");

  const alg = header.alg;
  if (!isAsymmetric(alg) || !algorithms.includes(alg)) {
    throw new TokenVerificationError("TOKEN_ALG_NOT_ALLOWED", `Algorithm ${String(alg)} is not accepted.`);
  }
  if (typeof header.kid !== "string" || header.kid.length === 0) {
    throw new TokenVerificationError("TOKEN_MALFORMED", "The token names no key (kid).");
  }

  const key = await cache.getKey(new URL(String(options.jwksUrl)).href, header.kid, { alg }, fetcher, now);
  let valid: boolean;
  try {
    valid = await subtle().verify(ALGORITHMS[alg].verify, key, signature, new TextEncoder().encode(signingInput));
  } catch {
    valid = false;
  }
  if (!valid) throw new TokenVerificationError("TOKEN_SIGNATURE_INVALID", "The token signature is invalid.");

  // Claims are checked only after the signature: never act on unauthenticated data.
  const nowSeconds = Math.floor(now / 1000);
  if (!isNumericDate(claims.exp)) throw new TokenVerificationError("TOKEN_MALFORMED", "The token has no expiry.");
  if (nowSeconds - skew >= claims.exp) throw new TokenVerificationError("TOKEN_EXPIRED", "The token has expired.");
  if (claims.nbf !== undefined) {
    if (!isNumericDate(claims.nbf)) throw new TokenVerificationError("TOKEN_MALFORMED", "Invalid nbf claim.");
    if (nowSeconds + skew < claims.nbf) throw new TokenVerificationError("TOKEN_NOT_YET_VALID", "The token is not valid yet.");
  }
  if (claims.iat !== undefined) {
    if (!isNumericDate(claims.iat)) throw new TokenVerificationError("TOKEN_MALFORMED", "Invalid iat claim.");
    if (claims.iat > nowSeconds + skew) throw new TokenVerificationError("TOKEN_NOT_YET_VALID", "The token was issued in the future.");
  }
  if (options.maxTokenAgeSeconds !== undefined) {
    if (!isNumericDate(claims.iat)) throw new TokenVerificationError("TOKEN_MALFORMED", "The token has no iat claim.");
    if (nowSeconds - skew > claims.iat + options.maxTokenAgeSeconds) {
      throw new TokenVerificationError("TOKEN_EXPIRED", "The token is older than maxTokenAgeSeconds.");
    }
  }
  if (typeof claims.iss !== "string" || !asList(options.issuer).includes(claims.iss)) {
    throw new TokenVerificationError("TOKEN_ISSUER_INVALID", "Unexpected token issuer.");
  }
  const tokenAudiences = typeof claims.aud === "string" ? [claims.aud] : Array.isArray(claims.aud) ? claims.aud : [];
  if (!asList(options.audience).some((aud) => tokenAudiences.includes(aud))) {
    throw new TokenVerificationError("TOKEN_AUDIENCE_INVALID", "Unexpected token audience.");
  }
  return claims as AccessTokenClaims;
}
