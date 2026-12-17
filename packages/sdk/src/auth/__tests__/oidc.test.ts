import { afterEach, describe, expect, it, vi } from "vitest";

import { decodeJwt } from "../encoding";
import { createOidcClient, OidcError, parseCallbackUrl, type OidcClientOptions } from "../oidc";
import { memoryStorage, type AuthStorage } from "../storage";
import { JwksCache } from "../verify";
import { CLIENT_ID, fakeIdp, IDP, makeKey, REDIRECT, sha256b64, signHs256, signJwt } from "./fake-idp";

type Idp = Awaited<ReturnType<typeof fakeIdp>>;

let seq = 0;
const flush = () => new Promise((r) => setTimeout(r, 20));

function client(idp: Idp, extra: Partial<OidcClientOptions> = {}) {
  return createOidcClient({
    issuer: IDP,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT,
    postLogoutRedirectUri: "https://app.example.test/",
    fetcher: idp.fetcher,
    storage: memoryStorage(),
    storageKey: `lumibase.oidc.test-${++seq}`,
    crossTab: false,
    autoRefresh: false,
    // A fresh key cache per client: every test has its own provider keys.
    jwksCache: new JwksCache(),
    // The hosted login page signs the user in and redirects back.
    openUrl: (url, ctx) => (ctx.kind === "sign_in" ? idp.authorize(url) : undefined),
    ...extra,
  });
}

async function expectOidcError(p: Promise<unknown>, code: string, reason?: string) {
  const err = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(err).toBeInstanceOf(OidcError);
  expect((err as OidcError).code).toBe(code);
  if (reason) expect((err as OidcError).reason).toBe(reason);
  return err as OidcError;
}

/** Start a sign-in without finishing it; returns the callback URL the provider would send. */
async function startAndAuthorize(idp: Idp, oidc: ReturnType<typeof client>, opts?: Parameters<Idp["authorize"]>[1]) {
  const { url } = await oidc.createSignInUrl();
  return { url, callback: idp.authorize(url, opts) };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("OIDC: discovery", () => {
  it("refuses a discovery document that names another issuer", async () => {
    const idp = await fakeIdp({ metadata: { issuer: "https://evil.example.test" } });
    await expectOidcError(client(idp).signIn(), "OIDC_ISSUER_MISMATCH");
  });

  it("refuses a provider without PKCE S256", async () => {
    const idp = await fakeIdp({ metadata: { code_challenge_methods_supported: ["plain"] } });
    await expectOidcError(client(idp).signIn(), "OIDC_PKCE_UNSUPPORTED");
  });

  it("refuses insecure endpoints and a provider without the code flow", async () => {
    const http = await fakeIdp({ metadata: { token_endpoint: "http://idp.example.test/token" } });
    await expectOidcError(client(http).signIn(), "OIDC_DISCOVERY_INVALID");
    const implicitOnly = await fakeIdp({ metadata: { response_types_supported: ["id_token token"] } });
    await expectOidcError(client(implicitOnly).signIn(), "OIDC_DISCOVERY_INVALID");
    const hmacOnly = await fakeIdp({ metadata: { id_token_signing_alg_values_supported: ["HS256", "none"] } });
    await expectOidcError(client(hmacOnly).signIn(), "OIDC_DISCOVERY_INVALID");
  });

  it("allows plain http only to a loopback host, not to a host that merely starts like one", async () => {
    for (const evil of [
      "http://localhost.evil.example/token",
      "http://127.0.0.1.evil.example/token",
      "http://localhost@evil.example/token",
      "http://127.0.0.1:80@evil.example/token",
      "http://localhostevil.example/token",
    ]) {
      const idp = await fakeIdp({ metadata: { token_endpoint: evil } });
      await expectOidcError(client(idp).signIn(), "OIDC_DISCOVERY_INVALID");
    }
    for (const ok of ["http://localhost/token", "http://localhost:8080/token", "http://127.0.0.1:9000/t", "http://[::1]:8080/t"]) {
      const idp = await fakeIdp({ metadata: { revocation_endpoint: ok } });
      await expect(client(idp).discover()).resolves.toMatchObject({ revocation_endpoint: ok });
    }
  });

  it("fetches discovery once and retries after a failure", async () => {
    const idp = await fakeIdp();
    let fail = true;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (fail) {
        fail = false;
        throw new TypeError("offline");
      }
      return idp.fetcher(input, init);
    }) as typeof fetch;
    const oidc = client(idp, { fetcher });
    await expectOidcError(oidc.discover(), "OIDC_DISCOVERY_FAILED");
    await oidc.discover();
    await oidc.discover();
    expect(idp.stats.discovery).toBe(1);
  });
});

describe("OIDC: authorization code + PKCE", () => {
  it("signs in: S256 challenge, state, nonce, scope; session stored; pending cleared", async () => {
    const idp = await fakeIdp();
    const storage = memoryStorage();
    let authorizationUrl = "";
    const oidc = client(idp, {
      storage,
      storageKey: "k",
      openUrl: (url) => {
        authorizationUrl = url;
        return idp.authorize(url);
      },
    });
    const events: string[] = [];
    oidc.onAuthStateChange((e) => events.push(e));
    const result = await oidc.signIn({ returnTo: "/account" });
    expect(result.status).toBe("signed_in");
    if (result.status !== "signed_in") return;
    expect(result.returnTo).toBe("/account");
    expect(result.session.claims.sub).toBe("user-1");
    expect(result.session.refreshToken).toMatch(/^rt_/);

    const { query } = parseCallbackUrl(authorizationUrl);
    expect(authorizationUrl.startsWith(`${IDP}/authorize?`)).toBe(true);
    expect(query.get("response_type")).toBe("code");
    expect(query.get("code_challenge_method")).toBe("S256");
    expect(query.get("code_challenge")).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(query.get("state")!.length).toBeGreaterThanOrEqual(32);
    expect(query.get("nonce")!.length).toBeGreaterThanOrEqual(32);
    expect(query.get("nonce")).toBe(result.session.claims.nonce);
    expect(query.get("scope")).toBe("openid profile email offline_access");
    expect(storage.data.has("k.pending")).toBe(false);
    expect(JSON.parse(storage.data.get("k")!).session.claims.sub).toBe("user-1");
    await flush();
    expect(events).toEqual(["INITIAL_SESSION", "SIGNED_IN"]);
  });

  it("redirect mode: signIn navigates, handleRedirectCallback finishes on the callback page", async () => {
    const idp = await fakeIdp();
    const storage = memoryStorage();
    const opened: string[] = [];
    const tab1 = client(idp, { storage, storageKey: "k", openUrl: (url) => void opened.push(url) });
    const out = await tab1.signIn();
    expect(out).toEqual({ status: "redirected", url: opened[0] });
    // The callback page is a fresh page load: a new client on the same storage.
    const tab2 = client(idp, { storage, storageKey: "k" });
    const callback = idp.authorize(opened[0]!);
    expect(tab2.isRedirectCallback(callback)).toBe(true);
    const done = await tab2.handleRedirectCallback(callback);
    expect(done.session.claims.email).toBe("ada@example.test");
    expect(tab2.getState().status).toBe("signed_in");
  });

  it("a cancelled auth session forgets the attempt", async () => {
    const idp = await fakeIdp();
    const storage = memoryStorage();
    const oidc = client(idp, { storage, storageKey: "k", openUrl: () => null });
    expect(await oidc.signIn()).toEqual({ status: "cancelled" });
    expect(storage.data.has("k.pending")).toBe(false);
  });

  it("signUp asks for prompt=create when the provider supports it, and omits it otherwise", async () => {
    const urls: string[] = [];
    const idp = await fakeIdp();
    await client(idp, { openUrl: (url) => void urls.push(url) }).signUp();
    expect(parseCallbackUrl(urls[0]!).query.get("prompt")).toBe("create");
    const old = await fakeIdp({ metadata: { prompt_values_supported: ["none", "login"] } });
    await client(old, { openUrl: (url) => void urls.push(url) }).signUp();
    expect(parseCallbackUrl(urls[1]!).query.has("prompt")).toBe(false);
  });

  it("PKCE: a code redeemed with another verifier is refused by the provider", async () => {
    const idp = await fakeIdp();
    const storage = memoryStorage();
    const oidc = client(idp, { storage, storageKey: "k" });
    const { url, callback } = await startAndAuthorize(idp, oidc);
    // The challenge in the URL is S256(verifier) of the stored attempt.
    const pending = JSON.parse(storage.data.get("k.pending")!) as Record<string, { codeVerifier: string }>;
    const attempt = Object.values(pending)[0]!;
    expect(parseCallbackUrl(url).query.get("code_challenge")).toBe(await sha256b64(attempt.codeVerifier));
    attempt.codeVerifier = "x".repeat(64);
    storage.data.set("k.pending", JSON.stringify(pending));
    const err = await expectOidcError(oidc.handleRedirectCallback(callback), "OIDC_TOKEN_ERROR");
    expect(err.providerError).toBe("invalid_grant");
    expect(oidc.getState().status).toBe("signed_out");
  });
});

describe("OIDC: callback checks", () => {
  it("state: an unknown state, a replayed callback and an expired attempt are refused", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock });
    const oidc = client(idp, { now: () => clock });
    const { callback } = await startAndAuthorize(idp, oidc);
    const forged = callback.replace(/state=[^&]+/, "state=forged");
    await expectOidcError(oidc.handleRedirectCallback(forged), "OIDC_STATE_MISMATCH");
    await oidc.handleRedirectCallback(callback);
    await expectOidcError(oidc.handleRedirectCallback(callback), "OIDC_STATE_MISMATCH");

    const late = await startAndAuthorize(idp, oidc);
    clock += 11 * 60_000;
    await expectOidcError(oidc.handleRedirectCallback(late.callback), "OIDC_STATE_MISMATCH");
    // A state is spent by any attempt, even one that fails later.
    expect(idp.stats.tokenCalls).toBe(1);
  });

  it("iss (RFC 9207): another issuer is refused; a missing iss is refused when promised", async () => {
    const idp = await fakeIdp();
    const oidc = client(idp);
    const a = await startAndAuthorize(idp, oidc, { extra: { iss: "https://evil.example.test" } });
    await expectOidcError(oidc.handleRedirectCallback(a.callback), "OIDC_ISS_MISMATCH");
    const b = await startAndAuthorize(idp, oidc, { drop: ["iss"] });
    await expectOidcError(oidc.handleRedirectCallback(b.callback), "OIDC_ISS_MISSING");
    expect(idp.stats.tokenCalls).toBe(0);

    // A provider that does not promise iss: its absence is fine.
    const plain = await fakeIdp({ issInResponse: false, metadata: { authorization_response_iss_parameter_supported: undefined } });
    const ok = client(plain);
    expect((await ok.signIn()).status).toBe("signed_in");
  });

  it("refuses an implicit-style callback and reports provider errors with a stable code", async () => {
    const idp = await fakeIdp();
    const oidc = client(idp);
    await expectOidcError(oidc.handleRedirectCallback(`${REDIRECT}#access_token=x&state=y`), "OIDC_CALLBACK_INVALID");
    const { callback } = await startAndAuthorize(idp, oidc, { drop: ["code"], extra: { error: "access_denied", error_description: "User said no" } });
    const err = await expectOidcError(oidc.handleRedirectCallback(callback), "OIDC_AUTHORIZATION_ERROR");
    expect(err.providerError).toBe("access_denied");
    expect(err.providerErrorDescription).toBe("User said no");
  });

  it("nonce: an ID token for another sign-in is refused", async () => {
    const idp = await fakeIdp();
    const oidc = client(idp);
    idp.tamperNextIdToken((claims) => ({ ...claims, nonce: "someone-elses" }));
    await expectOidcError(oidc.signIn(), "OIDC_NONCE_MISMATCH");
    expect(oidc.getState().status).toBe("signed_out");
  });
});

describe("OIDC: ID token validation", () => {
  const cases: Array<[string, (idp: Idp, claims: Record<string, unknown>) => Promise<string> | Record<string, unknown>, string]> = [
    ["wrong audience", (_i, c) => ({ ...c, aud: "another-client" }), "TOKEN_AUDIENCE_INVALID"],
    ["wrong issuer", (_i, c) => ({ ...c, iss: "https://evil.example.test" }), "TOKEN_ISSUER_INVALID"],
    ["expired", (_i, c) => ({ ...c, exp: Math.floor(Date.now() / 1000) - 3600, iat: Math.floor(Date.now() / 1000) - 7200 }), "TOKEN_EXPIRED"],
    ["issued in the future", (_i, c) => ({ ...c, iat: Math.floor(Date.now() / 1000) + 3600 }), "TOKEN_NOT_YET_VALID"],
    ["several audiences without azp", (_i, c) => ({ ...c, aud: [CLIENT_ID, "api"] }), "TOKEN_AUDIENCE_INVALID"],
    ["azp of another client", (_i, c) => ({ ...c, aud: [CLIENT_ID, "api"], azp: "api" }), "TOKEN_AUDIENCE_INVALID"],
    ["at_hash of another access token", (_i, c) => ({ ...c, at_hash: "AAAAAAAAAAAAAAAAAAAAAA" }), "TOKEN_AT_HASH_INVALID"],
    ["alg HS256 (key confusion)", (i, c) => signHs256(c, i.key.kid), "TOKEN_ALG_NOT_ALLOWED"],
    [
      "alg none",
      (_i, c) => {
        const e = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
        return Promise.resolve(`${e({ alg: "none", kid: "es-1" })}.${e(c)}.`);
      },
      "TOKEN_ALG_NOT_ALLOWED",
    ],
    [
      "tampered payload",
      async (i, c) => {
        const good = await signJwt(i.key, c);
        const [h, , s] = good.split(".");
        return `${h}.${Buffer.from(JSON.stringify({ ...c, sub: "admin" })).toString("base64url")}.${s}`;
      },
      "TOKEN_SIGNATURE_INVALID",
    ],
    [
      "signed by a key the provider does not publish",
      async (_i, c) => signJwt(await makeKey("es-1"), c),
      "TOKEN_SIGNATURE_INVALID",
    ],
  ];

  for (const [name, tamper, reason] of cases) {
    it(`refuses an ID token: ${name}`, async () => {
      const idp = await fakeIdp();
      const oidc = client(idp);
      idp.tamperNextIdToken((claims) => tamper(idp, claims));
      await expectOidcError(oidc.signIn(), "OIDC_ID_TOKEN_INVALID", reason);
      expect(oidc.getState().status).toBe("signed_out");
    });
  }

  it("refuses an RS256 token when only ES256 is pinned, and accepts it when allowed", async () => {
    const idp = await fakeIdp();
    const rsa = await makeKey("rs-1", "RS256");
    idp.keys.push(rsa);
    idp.tamperNextIdToken((claims) => signJwt(rsa, claims));
    await expectOidcError(client(idp, { idTokenAlgorithms: ["ES256"] }).signIn(), "OIDC_ID_TOKEN_INVALID", "TOKEN_ALG_NOT_ALLOWED");
    idp.tamperNextIdToken((claims) => signJwt(rsa, claims));
    expect((await client(idp).signIn()).status).toBe("signed_in");
  });
});

describe("OIDC: refresh", () => {
  function sharedStorage(): AuthStorage & { data: Map<string, string> } {
    const inner = memoryStorage();
    return { ...inner, data: inner.data, shared: true };
  }

  it("concurrent callers share ONE refresh; the refresh token rotates", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock, refreshDelayMs: 10 });
    const oidc = client(idp, { now: () => clock });
    await oidc.signIn();
    const before = oidc.getState().session!;
    clock += 900_000 - 30_000;
    const sessions = await Promise.all(Array.from({ length: 10 }, () => oidc.getSession()));
    expect(idp.stats.refreshes).toBe(1);
    expect(idp.stats.reuseDetected).toBe(0);
    expect(new Set(sessions.map((s) => s!.refreshToken)).size).toBe(1);
    expect(sessions[0]!.refreshToken).not.toBe(before.refreshToken);
    // The refreshed ID token was verified and names the same user.
    expect(sessions[0]!.idToken).not.toBe(before.idToken);
    expect(sessions[0]!.claims.sub).toBe("user-1");
  });

  it("two tabs refreshing at once use the refresh token ONCE (BroadcastChannel + lock)", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock, refreshDelayMs: 5 });
    const storage = sharedStorage();
    const storageKey = `lumibase.oidc.tabs-${++seq}`;
    const cache = new JwksCache();
    const make = () => client(idp, { storage, storageKey, crossTab: true, now: () => clock, jwksCache: cache });
    const a = make();
    const b = make();
    await Promise.all([a.ready, b.ready]);
    await a.signIn();
    await flush();
    expect(b.getState().session?.refreshToken).toBe(a.getState().session?.refreshToken);
    clock += 900_000;
    const [sa, sb] = await Promise.all([a.getSession(), b.getSession()]);
    expect(idp.stats.refreshes).toBe(1);
    expect(idp.stats.reuseDetected).toBe(0);
    expect(sa!.refreshToken).toBe(sb!.refreshToken);
    expect(idp.liveRefreshTokens()).toEqual([sa!.refreshToken]);
    await a.signOut();
    await flush();
    expect(b.getState().status).toBe("signed_out");
    a.close();
    b.close();
  });

  it("a tab that missed the broadcast adopts the rotation from storage instead of reusing its token", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock });
    const storage = sharedStorage();
    const storageKey = `lumibase.oidc.tabs-${++seq}`;
    const a = client(idp, { storage, storageKey, now: () => clock });
    await a.signIn();
    const b = client(idp, { storage, storageKey, now: () => clock });
    await b.ready;
    clock += 900_000;
    await a.refreshSession();
    const s = await b.getSession();
    expect(idp.stats.refreshes).toBe(1);
    expect(idp.stats.reuseDetected).toBe(0);
    expect(s!.refreshToken).toBe(a.getState().session!.refreshToken);
  });

  it("invalid_grant signs out; a 5xx keeps the session", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock });
    let down = false;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (down && url.endsWith("/token")) return new Response('{"error":"temporarily_unavailable"}', { status: 503 });
      return idp.fetcher(input, init);
    }) as typeof fetch;
    const oidc = client(idp, { now: () => clock, fetcher });
    await oidc.signIn();
    clock += 900_000 - 30_000;
    down = true;
    // Still valid for 30 s: the stale-but-valid token is returned.
    expect((await oidc.getSession())?.accessToken).toBe(oidc.getState().session!.accessToken);
    await expectOidcError(oidc.refreshSession(), "OIDC_TOKEN_ERROR");
    expect(oidc.getState().status).toBe("signed_in");
    down = false;
    for (const fam of idp.families.values()) fam.revoked = true;
    expect(await oidc.refreshSession()).toBeNull();
    expect(oidc.getState().status).toBe("signed_out");
  });

  it("a sign-out during an in-flight refresh revokes the pair that refresh produced", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock, refreshDelayMs: 30 });
    const oidc = client(idp, { now: () => clock, openUrl: (url, ctx) => (ctx.kind === "sign_in" ? idp.authorize(url) : undefined) });
    await oidc.signIn();
    clock += 900_000;
    const pending = oidc.getSession();
    await oidc.signOut();
    await pending;
    expect(oidc.getState().status).toBe("signed_out");
    expect(idp.liveRefreshTokens()).toEqual([]);
  });

  it("sign-out in a tab that missed a rotation revokes the CURRENT refresh token, not its stale one", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock });
    const storage = sharedStorage();
    const storageKey = `lumibase.oidc.tabs-${++seq}`;
    const a = client(idp, { storage, storageKey, now: () => clock });
    await a.signIn();
    const b = client(idp, { storage, storageKey, now: () => clock });
    await b.ready;
    clock += 900_000;
    await a.refreshSession();
    const rotated = a.getState().session!.refreshToken!;
    expect(b.getState().session!.refreshToken).not.toBe(rotated);
    await b.signOut();
    expect(idp.stats.revoked).toContain(rotated);
    expect(idp.liveRefreshTokens()).toEqual([]);
    expect(storage.data.has(storageKey)).toBe(false);
  });

  it("a refreshed ID token for another user is refused", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock });
    const oidc = client(idp, { now: () => clock });
    await oidc.signIn();
    clock += 900_000;
    idp.tamperNextIdToken((claims) => ({ ...claims, sub: "user-2" }));
    await expectOidcError(oidc.refreshSession(), "OIDC_ID_TOKEN_INVALID", "TOKEN_SUBJECT_CHANGED");
  });

  it("the auto-refresh timer backs off after failures instead of looping", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const idp = await fakeIdp({ now: () => Date.now() });
    let failures = 0;
    let fail = false;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (fail && url.endsWith("/token")) {
        failures++;
        throw new TypeError("offline");
      }
      return idp.fetcher(input, init);
    }) as typeof fetch;
    const oidc = client(idp, { fetcher, autoRefresh: true, now: () => Date.now() });
    await oidc.signIn();
    fail = true;
    await vi.advanceTimersByTimeAsync(900_000 + 120_000);
    // 2 min of retries with 2 s, 4 s, 8 s … backoff (+ jitter): a handful, not thousands.
    expect(failures).toBeGreaterThan(0);
    expect(failures).toBeLessThan(12);
    fail = false;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(idp.stats.refreshes).toBeGreaterThanOrEqual(1);
    oidc.close();
  });

  it("the auto-refresh timer re-arms when it fires before the due time by the client's clock", async () => {
    // setImmediate stays real: WebCrypto (ID-token signature, at_hash) settles
    // on the real event loop, so the fake clock is stepped with real turns between.
    vi.useFakeTimers({ now: 1_800_000_000_000, toFake: ["setTimeout", "clearTimeout", "Date"] });
    let lag = 0;
    const idp = await fakeIdp({ now: () => Date.now() });
    // Each fake-clock step waits for the work it started, not for a fixed
    // number of real turns: under CPU load WebCrypto can need many turns, and
    // a refresh still in flight when the clock jumps again misses its window.
    let inflight = 0;
    let awaitingState = false;
    const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
      inflight += 1;
      if (String(input instanceof Request ? input.url : input).endsWith("/token")) awaitingState = true;
      try {
        return await idp.fetcher(input, init);
      } finally {
        inflight -= 1;
      }
    }) as typeof fetch;
    const oidc = client(idp, { autoRefresh: true, now: () => Date.now() - lag, fetcher });
    const unsubscribe = oidc.subscribe(() => {
      awaitingState = false;
    });
    const settle = async () => {
      for (let i = 0; i < 20_000 && (i < 5 || inflight > 0 || awaitingState); i++) {
        await new Promise((r) => setImmediate(r));
      }
    };
    await oidc.signIn();
    await settle();
    lag = 10_000;
    for (let i = 0; i < 480; i++) {
      await vi.advanceTimersByTimeAsync(5_000);
      await settle();
    }
    expect(idp.stats.refreshes).toBeGreaterThanOrEqual(2);
    expect(idp.stats.reuseDetected).toBe(0);
    unsubscribe();
    oidc.close();
  });

  it("without a refresh token the session ends with its access token", async () => {
    let clock = 1_800_000_000_000;
    const idp = await fakeIdp({ now: () => clock });
    const oidc = client(idp, { now: () => clock, scope: "openid profile" });
    await oidc.signIn();
    expect(oidc.getState().session!.refreshToken).toBeNull();
    clock += 900_000;
    expect(await oidc.getSession()).toBeNull();
    expect(oidc.getState().status).toBe("signed_out");
  });
});

describe("OIDC: sign-out, userinfo, fetch", () => {
  it("revokes the refresh token, drops the session and builds the RP-initiated logout URL", async () => {
    const idp = await fakeIdp();
    const opened: Array<[string, string]> = [];
    const oidc = client(idp, {
      openUrl: (url, ctx) => {
        opened.push([ctx.kind, url]);
        return ctx.kind === "sign_in" ? idp.authorize(url) : undefined;
      },
    });
    await oidc.signIn();
    const { refreshToken, idToken } = oidc.getState().session!;
    const { url } = await oidc.signOut();
    expect(idp.stats.revoked).toEqual([refreshToken]);
    expect(oidc.getState().status).toBe("signed_out");
    const { query } = parseCallbackUrl(url!);
    expect(url!.startsWith(`${IDP}/logout?`)).toBe(true);
    expect(query.get("id_token_hint")).toBe(idToken);
    expect(query.get("client_id")).toBe(CLIENT_ID);
    expect(query.get("post_logout_redirect_uri")).toBe("https://app.example.test/");
    expect(query.get("state")).toBeTruthy();
    expect(opened.at(-1)).toEqual(["sign_out", url]);
  });

  it("a revocation endpoint that never answers neither keeps the user signed in nor blocks sign-out", async () => {
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const idp = await fakeIdp({ now: () => Date.now() });
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.endsWith("/revoke")) {
        return new Promise<Response>((_, reject) =>
          init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))),
        );
      }
      return idp.fetcher(input, init);
    }) as typeof fetch;
    const storage = memoryStorage();
    const storageKey = `lumibase.oidc.hang-${++seq}`;
    const oidc = client(idp, { fetcher, storage, storageKey, now: () => Date.now() });
    await oidc.signIn();
    let done = false;
    const out = oidc.signOut().then((r) => {
      done = true;
      return r;
    });
    await vi.advanceTimersByTimeAsync(0);
    // Signed out on this device at once, whatever the provider does.
    expect(oidc.getState().status).toBe("signed_out");
    expect(storage.data.has(storageKey)).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(done).toBe(true);
    expect((await out).url).toContain("/logout?");
  });

  it("without end_session_endpoint, sign-out is local only", async () => {
    const idp = await fakeIdp({ metadata: { end_session_endpoint: undefined } });
    const oidc = client(idp);
    await oidc.signIn();
    expect(await oidc.signOut()).toEqual({ url: null });
    expect(oidc.getState().status).toBe("signed_out");
  });

  it("userinfo must describe the ID token's subject", async () => {
    const idp = await fakeIdp();
    const oidc = client(idp);
    await oidc.signIn();
    expect((await oidc.getUser()).sub).toBe("user-1");
    idp.setUserinfoSub("user-2");
    await expectOidcError(oidc.getUser(), "OIDC_USERINFO_MISMATCH");
  });

  it("fetch sends the access token to resource origins only", async () => {
    const idp = await fakeIdp();
    const seen: Array<[string, string | null]> = [];
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = new Request(input, init);
      if (req.url.startsWith(IDP)) return idp.fetcher(input, init);
      seen.push([req.url, req.headers.get("authorization")]);
      return new Response("{}", { status: 200 });
    }) as typeof fetch;
    const oidc = client(idp, { fetcher, resourceOrigins: ["https://api.example.test"] });
    await oidc.signIn();
    await oidc.fetch("https://api.example.test/items");
    await oidc.fetch("https://other.example.test/items");
    expect(seen[0]![1]).toBe(`Bearer ${oidc.getState().session!.accessToken}`);
    expect(seen[1]![1]).toBeNull();
  });

  it("ID token claims are available (org claims pass through)", async () => {
    const idp = await fakeIdp();
    const oidc = client(idp);
    await oidc.signIn();
    const claims = oidc.getClaims()!;
    expect(claims.org_id).toBe("org_1");
    expect(decodeJwt(oidc.getState().session!.idToken).header.alg).toBe("ES256");
  });
});
