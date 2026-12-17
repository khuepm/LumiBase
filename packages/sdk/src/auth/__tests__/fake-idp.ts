/**
 * A small in-memory OpenID Connect provider for the OIDC client tests:
 * discovery, JWKS (real ES256 / RS256 keys), authorization codes bound to a
 * PKCE S256 challenge, single-use codes, rotating refresh tokens with reuse
 * detection, revocation, UserInfo and RP-initiated logout.
 */

import { bytesToBase64Url } from "../encoding";
import { parseCallbackUrl } from "../oidc";

export const IDP = "https://idp.example.test";
export const CLIENT_ID = "spa-client";
export const REDIRECT = "https://app.example.test/callback";

const enc = (v: unknown) => bytesToBase64Url(new TextEncoder().encode(JSON.stringify(v)));

export interface SigningKey {
  kid: string;
  alg: "ES256" | "RS256";
  privateKey: CryptoKey;
  jwk: Record<string, unknown>;
}

export async function makeKey(kid: string, alg: "ES256" | "RS256" = "ES256"): Promise<SigningKey> {
  const pair = (
    alg === "ES256"
      ? await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
      : await crypto.subtle.generateKey(
          { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
          true,
          ["sign", "verify"],
        )
  ) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const material = alg === "ES256" ? { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y } : { kty: pub.kty, n: pub.n, e: pub.e };
  return { kid, alg, privateKey: pair.privateKey, jwk: { ...material, kid, alg, use: "sig" } };
}

export async function signJwt(key: SigningKey, claims: Record<string, unknown>, header: Record<string, unknown> = {}): Promise<string> {
  const input = `${enc({ alg: key.alg, kid: key.kid, typ: "JWT", ...header })}.${enc(claims)}`;
  const params = key.alg === "ES256" ? { name: "ECDSA", hash: "SHA-256" } : { name: "RSASSA-PKCS1-v1_5" };
  const sig = await crypto.subtle.sign(params, key.privateKey, new TextEncoder().encode(input));
  return `${input}.${bytesToBase64Url(sig)}`;
}

export async function signHs256(claims: Record<string, unknown>, kid: string): Promise<string> {
  const input = `${enc({ alg: "HS256", kid, typ: "JWT" })}.${enc(claims)}`;
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode("secret"), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input));
  return `${input}.${bytesToBase64Url(sig)}`;
}

export async function sha256b64(value: string, half = false): Promise<string> {
  const out = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
  return bytesToBase64Url(half ? out.slice(0, 16) : out);
}

interface CodeGrant {
  clientId: string;
  redirectUri: string;
  challenge: string;
  method: string;
  nonce: string | undefined;
  sub: string;
  scope: string;
  used: boolean;
}

interface RefreshFamily {
  current: string;
  sub: string;
  revoked: boolean;
}

export interface FakeIdpOptions {
  now?: () => number;
  /** Metadata overrides (or deletions with `undefined`). */
  metadata?: Record<string, unknown>;
  /** Access-token lifetime in seconds. */
  accessTtl?: number;
  /** Issue refresh tokens. Default true. */
  refreshTokens?: boolean;
  /** Rotate refresh tokens. Default true. */
  rotate?: boolean;
  /** Delay the token endpoint's refresh answer (ms). */
  refreshDelayMs?: number;
  /** Include `iss` in the authorization response. Default true. */
  issInResponse?: boolean;
}

export async function fakeIdp(options: FakeIdpOptions = {}) {
  const now = options.now ?? Date.now;
  const key = await makeKey("es-1", "ES256");
  const keys: SigningKey[] = [key];
  const codes = new Map<string, CodeGrant>();
  const families = new Map<string, RefreshFamily>();
  const byRefresh = new Map<string, RefreshFamily>();
  const accessTokens = new Map<string, string>(); // token -> sub
  const stats = { discovery: 0, tokenCalls: 0, refreshes: 0, reuseDetected: 0, revoked: [] as string[], jwks: 0 };
  let seq = 0;
  /** Tamper with the next ID token (claims or how it is signed). */
  let nextIdToken: null | ((claims: Record<string, unknown>) => Promise<string> | string | Record<string, unknown>) = null;
  let userinfoSub: string | null = null;

  const metadata: Record<string, unknown> = {
    issuer: IDP,
    authorization_endpoint: `${IDP}/authorize`,
    token_endpoint: `${IDP}/token`,
    jwks_uri: `${IDP}/jwks`,
    userinfo_endpoint: `${IDP}/userinfo`,
    end_session_endpoint: `${IDP}/logout`,
    revocation_endpoint: `${IDP}/revoke`,
    scopes_supported: ["openid", "profile", "email", "offline_access"],
    response_types_supported: ["code"],
    code_challenge_methods_supported: ["S256"],
    id_token_signing_alg_values_supported: ["ES256", "RS256"],
    prompt_values_supported: ["none", "login", "consent", "create"],
    authorization_response_iss_parameter_supported: true,
  };
  for (const [k, v] of Object.entries(options.metadata ?? {})) {
    if (v === undefined) delete metadata[k];
    else metadata[k] = v;
  }

  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  async function idTokenFor(sub: string, nonce: string | undefined, accessToken: string): Promise<string> {
    const nowS = Math.floor(now() / 1000);
    const claims: Record<string, unknown> = {
      iss: IDP,
      sub,
      aud: CLIENT_ID,
      exp: nowS + 600,
      iat: nowS,
      ...(nonce !== undefined ? { nonce } : {}),
      at_hash: await sha256b64(accessToken, true),
      name: "Ada Lovelace",
      email: "ada@example.test",
      org_id: "org_1",
      organizations: [
        { id: "org_1", name: "Analytical Engines" },
        { id: "org_2", name: "Difference Ltd" },
      ],
    };
    if (nextIdToken) {
      const hook = nextIdToken;
      nextIdToken = null;
      const out = await hook(claims);
      return typeof out === "string" ? out : signJwt(key, out);
    }
    return signJwt(key, claims);
  }

  function issueRefresh(fam: RefreshFamily): string {
    const token = `rt_${++seq}_${Math.random().toString(36).slice(2)}`;
    fam.current = token;
    byRefresh.set(token, fam);
    return token;
  }

  async function tokens(sub: string, nonce: string | undefined, scope: string, fam?: RefreshFamily) {
    const access = `at_${++seq}`;
    accessTokens.set(access, sub);
    const body: Record<string, unknown> = {
      access_token: access,
      token_type: "Bearer",
      expires_in: options.accessTtl ?? 900,
      scope,
      id_token: await idTokenFor(sub, nonce, access),
    };
    if (options.refreshTokens !== false && scope.split(" ").includes("offline_access")) {
      const family = fam ?? { current: "", sub, revoked: false };
      if (!fam) families.set(`f${++seq}`, family);
      body.refresh_token = fam && options.rotate === false ? fam.current : issueRefresh(family);
    }
    return body;
  }

  const fetcher = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (url.origin !== IDP) return new Response("not found", { status: 404 });
    switch (url.pathname) {
      case "/.well-known/openid-configuration":
        stats.discovery++;
        return json(200, metadata);
      case "/jwks":
        stats.jwks++;
        return json(200, { keys: keys.map((k) => k.jwk) });
      case "/token": {
        stats.tokenCalls++;
        const form = new URLSearchParams(await request.text());
        if (form.get("client_id") !== CLIENT_ID) return json(401, { error: "invalid_client" });
        if (form.get("grant_type") === "authorization_code") {
          const grant = codes.get(form.get("code") ?? "");
          if (!grant || grant.used) return json(400, { error: "invalid_grant", error_description: "code unknown or used" });
          grant.used = true;
          if (grant.redirectUri !== form.get("redirect_uri")) return json(400, { error: "invalid_grant", error_description: "redirect_uri" });
          const verifier = form.get("code_verifier") ?? "";
          if (grant.method !== "S256" || (await sha256b64(verifier)) !== grant.challenge) {
            return json(400, { error: "invalid_grant", error_description: "PKCE verification failed" });
          }
          return json(200, await tokens(grant.sub, grant.nonce, grant.scope));
        }
        if (form.get("grant_type") === "refresh_token") {
          const presented = form.get("refresh_token") ?? "";
          const fam = byRefresh.get(presented);
          if (options.refreshDelayMs) await new Promise((r) => setTimeout(r, options.refreshDelayMs));
          if (!fam || fam.revoked) return json(400, { error: "invalid_grant" });
          if (fam.current !== presented) {
            stats.reuseDetected++;
            fam.revoked = true;
            return json(400, { error: "invalid_grant", error_description: "reuse" });
          }
          stats.refreshes++;
          return json(200, await tokens(fam.sub, undefined, "openid profile email offline_access", fam));
        }
        return json(400, { error: "unsupported_grant_type" });
      }
      case "/revoke": {
        const form = new URLSearchParams(await request.text());
        const token = form.get("token") ?? "";
        stats.revoked.push(token);
        const fam = byRefresh.get(token);
        if (fam && fam.current === token) fam.revoked = true;
        return new Response(null, { status: 200 });
      }
      case "/userinfo": {
        const auth = request.headers.get("authorization") ?? "";
        const sub = accessTokens.get(auth.replace(/^Bearer /, ""));
        if (!sub) return json(401, { error: "invalid_token" });
        return json(200, { sub: userinfoSub ?? sub, name: "Ada Lovelace", email: "ada@example.test" });
      }
      default:
        return new Response("not found", { status: 404 });
    }
  };

  return {
    key,
    keys,
    metadata,
    stats,
    fetcher: fetcher as typeof fetch,
    families,
    tamperNextIdToken(fn: (claims: Record<string, unknown>) => Promise<string> | string | Record<string, unknown>) {
      nextIdToken = fn;
    },
    setUserinfoSub(sub: string | null) {
      userinfoSub = sub;
    },
    /** What the hosted login page does when the user signs in: answer the redirect. */
    authorize(authorizationUrl: string, opts: { sub?: string; extra?: Record<string, string>; drop?: string[] } = {}): string {
      const { query } = parseCallbackUrl(authorizationUrl);
      const redirectUri = query.get("redirect_uri")!;
      const code = `code_${++seq}`;
      codes.set(code, {
        clientId: query.get("client_id")!,
        redirectUri,
        challenge: query.get("code_challenge") ?? "",
        method: query.get("code_challenge_method") ?? "plain",
        nonce: query.get("nonce"),
        sub: opts.sub ?? "user-1",
        scope: query.get("scope") ?? "openid",
        used: false,
      });
      const params = new URLSearchParams({ code, state: query.get("state") ?? "" });
      if (options.issInResponse !== false) params.set("iss", IDP);
      for (const [k, v] of Object.entries(opts.extra ?? {})) params.set(k, v);
      for (const k of opts.drop ?? []) params.delete(k);
      return `${redirectUri}?${params.toString()}`;
    },
    liveRefreshTokens(): string[] {
      return [...families.values()].filter((f) => !f.revoked).map((f) => f.current);
    },
  };
}
