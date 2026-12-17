import { beforeAll, describe, expect, it, vi } from "vitest";

import { bytesToBase64Url } from "../encoding";
import { JwksCache, TokenVerificationError, verifyAccessToken, type VerifyAccessTokenOptions } from "../verify";

const ISSUER = "https://cms.example.test";
const JWKS_URL = `${ISSUER}/.well-known/jwks.json`;
const NOW = 1_800_000_000_000;
const nowS = Math.floor(NOW / 1000);

const enc = (v: unknown) => bytesToBase64Url(new TextEncoder().encode(JSON.stringify(v)));

interface KeyPair {
  kid: string;
  privateKey: CryptoKey;
  jwk: JsonWebKey & { kid: string; alg: string; use: string };
}

async function es256Key(kid: string): Promise<KeyPair> {
  const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
  const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
  // Exactly what the CMS publishes: kty, crv, x, y, kid, alg, use.
  return { kid, privateKey: pair.privateKey, jwk: { kty: pub.kty, crv: pub.crv, x: pub.x, y: pub.y, kid, alg: "ES256", use: "sig" } };
}

async function signEs256(key: KeyPair, claims: Record<string, unknown>, header: Record<string, unknown> = {}) {
  const input = `${enc({ alg: "ES256", kid: key.kid, typ: "JWT", ...header })}.${enc(claims)}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode(input));
  return `${input}.${bytesToBase64Url(sig)}`;
}

async function signHs256(secret: Uint8Array<ArrayBuffer>, claims: Record<string, unknown>, kid: string) {
  const input = `${enc({ alg: "HS256", kid, typ: "JWT" })}.${enc(claims)}`;
  const key = await crypto.subtle.importKey("raw", secret, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(input));
  return `${input}.${bytesToBase64Url(sig)}`;
}

const claims = (extra: Record<string, unknown> = {}) => ({
  iss: ISSUER,
  aud: "frontend",
  userId: "usr_1",
  email: "a@example.test",
  roles: ["member"],
  siteId: "site_1",
  sid: "sess_1",
  iat: nowS - 10,
  exp: nowS + 900,
  ...extra,
});

let k1: KeyPair;
let k2: KeyPair;

beforeAll(async () => {
  k1 = await es256Key("k1");
  k2 = await es256Key("k2");
});

function jwksServer(keys: () => unknown[]) {
  const fetcher = vi.fn(async () =>
    new Response(JSON.stringify({ keys: keys() }), { status: 200, headers: { "content-type": "application/json", "cache-control": "public, max-age=300" } }),
  );
  return fetcher;
}

function opts(fetcher: typeof fetch, extra: Partial<VerifyAccessTokenOptions> = {}): VerifyAccessTokenOptions {
  return { issuer: ISSUER, audience: "frontend", jwksUrl: JWKS_URL, fetcher, cache: new JwksCache(), now: () => NOW, ...extra };
}

async function code(promise: Promise<unknown>): Promise<string> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(TokenVerificationError);
    return (err as TokenVerificationError).code;
  }
  throw new Error("expected a rejection");
}

describe("verifyAccessToken (real ES256)", () => {
  it("accepts a valid token and returns its claims", async () => {
    const fetcher = jwksServer(() => [k1.jwk]);
    const token = await signEs256(k1, claims());
    const out = await verifyAccessToken(token, opts(fetcher as unknown as typeof fetch));
    expect(out).toMatchObject({ userId: "usr_1", siteId: "site_1", aud: "frontend" });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("rejects expired, not-yet-valid and future-issued tokens, within a bounded skew", async () => {
    const f = jwksServer(() => [k1.jwk]) as unknown as typeof fetch;
    expect(await code(verifyAccessToken(await signEs256(k1, claims({ exp: nowS - 31 })), opts(f)))).toBe("TOKEN_EXPIRED");
    // 20 s past exp is inside the default 30 s skew.
    await expect(verifyAccessToken(await signEs256(k1, claims({ exp: nowS - 20 })), opts(f))).resolves.toBeTruthy();
    expect(await code(verifyAccessToken(await signEs256(k1, claims({ nbf: nowS + 120 })), opts(f)))).toBe("TOKEN_NOT_YET_VALID");
    expect(await code(verifyAccessToken(await signEs256(k1, claims({ iat: nowS + 3600 })), opts(f)))).toBe("TOKEN_NOT_YET_VALID");
    // A huge requested skew is capped at 5 minutes.
    const old = await signEs256(k1, claims({ exp: nowS - 3600 }));
    expect(await code(verifyAccessToken(old, opts(f, { clockSkewSeconds: 86_400 })))).toBe("TOKEN_EXPIRED");
    expect(await code(verifyAccessToken(await signEs256(k1, claims({ exp: undefined })), opts(f)))).toBe("TOKEN_MALFORMED");
    expect(await code(verifyAccessToken(await signEs256(k1, claims({ iat: nowS - 7200 })), opts(f, { maxTokenAgeSeconds: 3600 })))).toBe(
      "TOKEN_EXPIRED",
    );
  });

  it("rejects the wrong issuer and the wrong audience", async () => {
    const f = jwksServer(() => [k1.jwk]) as unknown as typeof fetch;
    expect(await code(verifyAccessToken(await signEs256(k1, claims({ iss: "https://evil.test" })), opts(f)))).toBe("TOKEN_ISSUER_INVALID");
    expect(await code(verifyAccessToken(await signEs256(k1, claims({ iss: undefined })), opts(f)))).toBe("TOKEN_ISSUER_INVALID");
    expect(await code(verifyAccessToken(await signEs256(k1, claims({ aud: "studio" })), opts(f)))).toBe("TOKEN_AUDIENCE_INVALID");
    await expect(verifyAccessToken(await signEs256(k1, claims({ aud: ["x", "frontend"] })), opts(f))).resolves.toBeTruthy();
    await expect(verifyAccessToken(await signEs256(k1, claims({ aud: "studio" })), opts(f, { audience: ["frontend", "studio"] }))).resolves.toBeTruthy();
  });

  it("rejects an unknown kid after ONE rate-limited refetch", async () => {
    const fetcher = jwksServer(() => [k1.jwk]);
    const cache = new JwksCache({ refetchCooldownMs: 30_000 });
    let now = NOW;
    const o = opts(fetcher as unknown as typeof fetch, { cache, now: () => now });
    await verifyAccessToken(await signEs256(k1, claims()), o);
    expect(fetcher).toHaveBeenCalledTimes(1);

    const stranger = await es256Key("k-unknown");
    now += 31_000;
    expect(await code(verifyAccessToken(await signEs256(stranger, claims()), o))).toBe("TOKEN_KID_UNKNOWN");
    expect(fetcher).toHaveBeenCalledTimes(2);
    // A flood of unknown kids inside the cooldown costs no further requests.
    for (let i = 0; i < 20; i++) {
      expect(await code(verifyAccessToken(await signEs256({ ...stranger, kid: `rand-${i}` }, claims()), o))).toBe("TOKEN_KID_UNKNOWN");
    }
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("picks up a rotated-in key on an unknown kid", async () => {
    let published = [k1.jwk];
    const fetcher = jwksServer(() => published);
    const cache = new JwksCache({ refetchCooldownMs: 1000 });
    let now = NOW;
    const o = opts(fetcher as unknown as typeof fetch, { cache, now: () => now });
    await verifyAccessToken(await signEs256(k1, claims()), o);
    published = [k1.jwk, k2.jwk];
    now += 2000;
    await expect(verifyAccessToken(await signEs256(k2, claims()), o)).resolves.toBeTruthy();
    expect(fetcher).toHaveBeenCalledTimes(2);
    // Cached now: no third fetch.
    await verifyAccessToken(await signEs256(k2, claims()), o);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("refuses alg: none", async () => {
    const f = jwksServer(() => [k1.jwk]) as unknown as typeof fetch;
    const token = `${enc({ alg: "none", kid: "k1", typ: "JWT" })}.${enc(claims())}.`;
    expect(await code(verifyAccessToken(token, opts(f)))).toBe("TOKEN_ALG_NOT_ALLOWED");
    const noSig = `${enc({ alg: "none", kid: "k1" })}.${enc(claims())}`;
    expect(await code(verifyAccessToken(noSig, opts(f)))).toBe("TOKEN_MALFORMED");
  });

  it("refuses HS256 signed with the public key as the HMAC secret (algorithm confusion)", async () => {
    const f = jwksServer(() => [k1.jwk]) as unknown as typeof fetch;
    const spki = new Uint8Array(await crypto.subtle.exportKey("spki", await crypto.subtle.importKey("jwk", k1.jwk, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"])));
    const jwkBytes = new TextEncoder().encode(JSON.stringify(k1.jwk));
    for (const secret of [spki, jwkBytes]) {
      const forged = await signHs256(secret, claims(), "k1");
      expect(await code(verifyAccessToken(forged, opts(f)))).toBe("TOKEN_ALG_NOT_ALLOWED");
    }
    // Even a caller who lists HS256 does not get HMAC verification.
    expect(await code(verifyAccessToken("x.y.z", opts(f, { algorithms: ["HS256" as never] })))).toBe("VERIFIER_MISCONFIGURED");
    expect(await code(verifyAccessToken("x.y.z", opts(f, { algorithms: ["none" as never] })))).toBe("VERIFIER_MISCONFIGURED");
  });

  it("refuses a tampered payload, a key that does not fit the alg, and malformed input", async () => {
    const f = jwksServer(() => [k1.jwk]) as unknown as typeof fetch;
    const good = await signEs256(k1, claims());
    const [h, , s] = good.split(".");
    expect(await code(verifyAccessToken(`${h}.${enc(claims({ roles: ["admin"] }))}.${s}`, opts(f)))).toBe("TOKEN_SIGNATURE_INVALID");
    // Signature made by another key under k1's kid.
    expect(await code(verifyAccessToken(await signEs256({ ...k2, kid: "k1" }, claims()), opts(f)))).toBe("TOKEN_SIGNATURE_INVALID");
    const wrongAlgKey = jwksServer(() => [{ ...k1.jwk, alg: "ES384" }]) as unknown as typeof fetch;
    expect(await code(verifyAccessToken(good, opts(wrongAlgKey)))).toBe("TOKEN_ALG_NOT_ALLOWED");
    expect(await code(verifyAccessToken("not-a-jwt", opts(f)))).toBe("TOKEN_MALFORMED");
    expect(await code(verifyAccessToken("a".repeat(10_000), opts(f)))).toBe("TOKEN_MALFORMED");
    expect(await code(verifyAccessToken(await signEs256(k1, claims(), { kid: undefined }), opts(f)))).toBe("TOKEN_MALFORMED");
    expect(await code(verifyAccessToken(await signEs256(k1, claims(), { crit: ["exp"] }), opts(f)))).toBe("TOKEN_MALFORMED");
  });

  it("reports JWKS_UNAVAILABLE when the endpoint answers 404 (HS256-only deployment)", async () => {
    const fetcher = vi.fn(async () => new Response(JSON.stringify({ errors: [{ code: "NOT_FOUND" }] }), { status: 404 }));
    expect(await code(verifyAccessToken(await signEs256(k1, claims()), opts(fetcher as unknown as typeof fetch)))).toBe("JWKS_UNAVAILABLE");
  });

  it("keeps the cache bounded", async () => {
    const cache = new JwksCache({ maxSets: 2, maxKeysPerSet: 1 });
    const fetcher = jwksServer(() => [k2.jwk, k1.jwk]) as unknown as typeof fetch;
    // Only the first key of the document is kept.
    expect(await code(verifyAccessToken(await signEs256(k1, claims()), opts(fetcher, { cache })))).toBe("TOKEN_KID_UNKNOWN");
    for (const host of ["a", "b", "c"]) {
      await verifyAccessToken(await signEs256(k2, claims()), opts(fetcher, { cache, jwksUrl: `https://${host}.test/jwks` }));
    }
    expect((cache as unknown as { sets: Map<string, unknown> }).sets.size).toBe(2);
  });

  it("concurrent verifications share one JWKS fetch", async () => {
    const fetcher = jwksServer(() => [k1.jwk]);
    const o = opts(fetcher as unknown as typeof fetch);
    const token = await signEs256(k1, claims());
    await Promise.all(Array.from({ length: 10 }, () => verifyAccessToken(token, o)));
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
