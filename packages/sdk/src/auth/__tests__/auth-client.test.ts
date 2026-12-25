import { describe, expect, it, vi } from "vitest";

import { createLumiClient, LumiError } from "../../client";
import { createAuthClient, type AuthChangeEvent } from "../client";
import { AuthError } from "../errors";
import { memoryStorage } from "../storage";
import type { WebAuthnAdapter } from "../webauthn";
import { BASE, fakeCms, SITE } from "./fake-cms";

const webauthn: WebAuthnAdapter = {
  get: vi.fn(async () => ({ id: "cred-1", rawId: "cred-1", type: "public-key" as const, response: {}, clientExtensionResults: {} })),
  create: vi.fn(async () => ({ id: "cred-new", rawId: "cred-new", type: "public-key" as const, response: {}, clientExtensionResults: {} })),
};

function setup(opts: { now?: () => number } = {}) {
  const cms = fakeCms({ now: opts.now });
  const storage = memoryStorage();
  const auth = createAuthClient({
    url: BASE,
    siteId: SITE,
    fetcher: cms.fetcher,
    storage,
    crossTab: false,
    autoRefresh: false,
    webauthn,
    now: opts.now,
  });
  const events: Array<[AuthChangeEvent, string | null]> = [];
  auth.onAuthStateChange((event, session) => events.push([event, session?.refreshToken ?? null]));
  return { cms, auth, storage, events };
}

async function expectAuthError(promise: Promise<unknown>, code: string, status?: number) {
  const error = await promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(AuthError);
  expect(error).toBeInstanceOf(LumiError);
  expect((error as AuthError).code).toBe(code);
  if (status !== undefined) expect((error as AuthError).status).toBe(status);
}

describe("auth client — sign-up, email, password", () => {
  it("signs up and verifies an email", async () => {
    const { auth, cms } = setup();
    await expect(auth.signUp({ email: "new@example.test", password: "Secret-pass-1" })).resolves.toEqual({
      status: "pending_verification",
    });
    await expect(auth.email.verify({ token: "verify-ok" })).resolves.toEqual({ status: "verified" });
    await expectAuthError(auth.email.verify({ token: "nope" }), "INVALID_TOKEN", 400);
    await expect(auth.email.resendVerification({ email: "new@example.test" })).resolves.toEqual({ status: "sent" });
    expect(cms.calls.every((c) => c.auth === null)).toBe(true);
  });

  it("sends the site header and the configured realm", async () => {
    const cms = fakeCms();
    const auth = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage(), realm: "frontend", crossTab: false });
    await auth.password.forgot({ email: "a@example.test" });
    expect(cms.calls[0]!.body).toEqual({ email: "a@example.test", realm: "frontend" });
    await expect(auth.password.policy()).resolves.toMatchObject({ realm: "frontend" });
  });

  it("forgot / reset password, with the error path", async () => {
    const { auth } = setup();
    await expect(auth.password.forgot({ email: "a@example.test" })).resolves.toEqual({ status: "requested" });
    await expect(auth.password.reset({ token: "reset-ok", password: "New-pass-123" })).resolves.toEqual({ status: "reset" });
    await expectAuthError(auth.password.reset({ token: "bad", password: "x" }), "INVALID_TOKEN");
  });

  it("change password signs out locally (the CMS revoked every session)", async () => {
    const { auth, cms, storage, events } = setup();
    cms.addUser("a@example.test");
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    await expectAuthError(auth.password.change({ currentPassword: "wrong", newPassword: "N3w-pass-word" }), "INVALID_CREDENTIALS", 401);
    // A wrong password is not an expired session: no refresh was attempted.
    expect(cms.stats.refreshes).toBe(0);
    await auth.password.change({ currentPassword: "Secret-pass-1", newPassword: "N3w-pass-word" });
    expect(auth.getState()).toEqual({ status: "signed_out", session: null });
    expect(storage.data.size).toBe(0);
    expect(events.at(-1)?.[0]).toBe("SIGNED_OUT");
  });
});

describe("auth client — sign-in methods", () => {
  it("password: adopts and persists the session, emits SIGNED_IN", async () => {
    const { auth, cms, storage, events } = setup();
    cms.addUser("a@example.test");
    const result = await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    expect(result.status).toBe("signed_in");
    if (result.status !== "signed_in") return;
    expect(result.session.user?.email).toBe("a@example.test");
    expect(result.session.expiresAt).toBeTypeOf("number");
    expect(auth.getState().status).toBe("signed_in");
    expect(JSON.parse([...storage.data.values()][0]!).session.refreshToken).toBe(result.session.refreshToken);
    expect(events.map((e) => e[0])).toEqual(["INITIAL_SESSION", "SIGNED_IN"]);
  });

  it("password: wrong credentials and unverified account are AuthErrors", async () => {
    const { auth, cms } = setup();
    cms.addUser("a@example.test");
    cms.addUser("u@example.test", "Secret-pass-1", { verified: false });
    await expectAuthError(auth.signIn.password({ email: "a@example.test", password: "nope" }), "INVALID_CREDENTIALS", 401);
    await expectAuthError(auth.signIn.password({ email: "u@example.test", password: "Secret-pass-1" }), "ACCOUNT_DISABLED", 403);
    expect(auth.getState().status).toBe("signed_out");
  });

  it("password → mfa_required → TOTP / recovery code / email code / passkey", async () => {
    const { auth, cms } = setup();
    cms.addUser("m@example.test", "Secret-pass-1", { totp: true, passkeys: [{ id: "pk", name: "Key" }] });
    const start = () => auth.signIn.password({ email: "m@example.test", password: "Secret-pass-1" });

    const first = await start();
    expect(first.status).toBe("mfa_required");
    if (first.status !== "mfa_required") return;
    expect(first.challenge.methods).toEqual(["totp", "webauthn", "email_otp"]);
    expect(auth.getState().status).toBe("signed_out");
    await expectAuthError(auth.mfa.verifyTotp({ challengeToken: first.challenge.challengeToken, code: "000000" }), "INVALID_CODE", 401);
    // A wrong code never triggers a refresh-and-retry, and spends the challenge.
    expect(cms.stats.refreshes).toBe(0);
    await expectAuthError(auth.mfa.verifyTotp({ challengeToken: first.challenge.challengeToken, code: "123456" }), "INVALID_TOKEN", 401);
    const retry = await start();
    if (retry.status !== "mfa_required") throw new Error("expected mfa");
    const s1 = await auth.mfa.verifyTotp({ challengeToken: retry.challenge.challengeToken, code: "123456" });
    expect(auth.getState().session).toEqual(s1);

    const second = await start();
    if (second.status !== "mfa_required") throw new Error("expected mfa");
    await auth.mfa.verifyRecoveryCode({ challengeToken: second.challenge.challengeToken, recoveryCode: "ABCD-EFGH-JKLM" });

    const third = await start();
    if (third.status !== "mfa_required") throw new Error("expected mfa");
    await expect(auth.mfa.sendEmailCode({ challengeToken: third.challenge.challengeToken })).resolves.toMatchObject({ status: "sent" });
    await auth.mfa.verifyEmailCode({ challengeToken: third.challenge.challengeToken, code: "654321" });
    const badEmail = await start();
    if (badEmail.status !== "mfa_required") throw new Error("expected mfa");
    await expectAuthError(auth.mfa.verifyEmailCode({ challengeToken: badEmail.challenge.challengeToken, code: "000000" }), "INVALID_CODE");

    const fourth = await start();
    if (fourth.status !== "mfa_required") throw new Error("expected mfa");
    await auth.mfa.verifyPasskey({ challengeToken: fourth.challenge.challengeToken });
    const verify = cms.calls.filter((c) => c.path === "/api/v1/auth/passkey/verify").at(-1)!;
    expect(verify.body).toMatchObject({ challengeToken: fourth.challenge.challengeToken, response: { id: "cred-1" } });
    await expectAuthError(auth.mfa.verifyTotp({ challengeToken: "expired", code: "123456" }), "INVALID_TOKEN");
  });

  it("email code (passwordless)", async () => {
    const { auth, cms } = setup();
    cms.addUser("p@example.test");
    await expect(auth.signIn.emailOtp.request({ email: "p@example.test" })).resolves.toEqual({ status: "requested" });
    await expectAuthError(auth.signIn.emailOtp.verify({ email: "p@example.test", code: "999999" }), "INVALID_CODE");
    const result = await auth.signIn.emailOtp.verify({ email: "p@example.test", code: "111111" });
    expect(result.status).toBe("signed_in");
  });

  it("magic link: request, redeem from a token or the landing URL", async () => {
    const { auth, cms } = setup();
    cms.addUser("l@example.test");
    await expectAuthError(auth.signIn.magicLink.request({ email: "l@example.test", redirectUrl: "https://evil.test/" }), "REDIRECT_NOT_ALLOWED", 400);
    await auth.signIn.magicLink.request({ email: "l@example.test", redirectUrl: "https://app.example.test/welcome" });
    await expectAuthError(auth.signIn.magicLink.verify({ url: "https://app.example.test/welcome" }), "MAGIC_LINK_MISSING");
    const r = await auth.signIn.magicLink.verify({ url: "https://app.example.test/welcome?token=link-token-0123456789" });
    expect(r.status).toBe("signed_in");
    await expectAuthError(auth.signIn.magicLink.verify({ token: "used-token-0123456789" }), "MAGIC_LINK_INVALID", 401);
  });

  it("social: PKCE start, state check, code exchange", async () => {
    const { auth, cms, storage } = setup();
    const user = cms.addUser("s@example.test");
    await expect(auth.signIn.social.providers()).resolves.toEqual([{ provider: "google" }]);
    const start = await auth.signIn.social.start({ provider: "google", redirectUri: "https://app.example.test/callback", redirect: false });
    const startCall = cms.calls.find((c) => c.path.endsWith("/google/start"))!;
    expect(startCall.body).toMatchObject({ codeChallengeMethod: "S256", redirectUri: "https://app.example.test/callback" });
    expect(String((startCall.body as { codeChallenge: string }).codeChallenge)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const { code, state } = cms.completeSocial(start.authorizationUrl, user.id);

    // A forged state (CSRF) is refused and the pending start is consumed.
    await expectAuthError(auth.signIn.social.callback(`https://app.example.test/callback?code=${code}&state=forged`), "SOCIAL_STATE_MISMATCH");
    await expectAuthError(auth.signIn.social.callback(`https://app.example.test/callback?code=${code}&state=${state}`), "SOCIAL_STATE_MISMATCH");

    const again = await auth.signIn.social.start({ provider: "google", redirectUri: "https://app.example.test/callback", redirect: false });
    const fresh = cms.completeSocial(again.authorizationUrl, user.id);
    const result = await auth.signIn.social.callback(`https://app.example.test/callback?code=${fresh.code}&state=${fresh.state}`);
    expect(result.status).toBe("signed_in");
    expect([...storage.data.keys()].some((k) => k.endsWith(".social"))).toBe(false);
  });

  it("social: provider errors and disallowed redirect URIs", async () => {
    const { auth } = setup();
    await expectAuthError(
      auth.signIn.social.start({ provider: "google", redirectUri: "https://evil.test/cb", redirect: false }),
      "REDIRECT_URI_NOT_ALLOWED",
      400,
    );
    await auth.signIn.social.start({ provider: "google", redirectUri: "https://app.example.test/callback", redirect: false });
    await expectAuthError(auth.signIn.social.callback("https://app.example.test/callback?error=SOCIAL_CANCELLED&state=x"), "SOCIAL_CANCELLED");
    await expectAuthError(auth.signIn.social.callback("https://app.example.test/callback"), "SOCIAL_CALLBACK_INVALID");
  });

  it("passkey (passwordless) defaults to the frontend realm", async () => {
    const { auth, cms } = setup();
    cms.addUser("k@example.test");
    const r = await auth.signIn.passkey();
    expect(r.status).toBe("signed_in");
    expect(cms.calls.find((c) => c.path === "/api/v1/auth/passkey/options")!.body).toEqual({ realm: "frontend" });
    expect(webauthn.get).toHaveBeenCalledWith(expect.objectContaining({ challenge: "Y2hhbGxlbmdl" }));
  });

  it("passkey without a browser or adapter fails with WEBAUTHN_UNSUPPORTED", async () => {
    const cms = fakeCms();
    cms.addUser("k@example.test");
    const auth = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage(), crossTab: false });
    await expectAuthError(auth.signIn.passkey(), "WEBAUTHN_UNSUPPORTED");
  });

  it("network failure is NETWORK_ERROR with status 0", async () => {
    const auth = createAuthClient({
      url: BASE,
      siteId: SITE,
      storage: memoryStorage(),
      crossTab: false,
      fetcher: (async () => {
        throw new TypeError("fetch failed");
      }) as typeof fetch,
    });
    await expectAuthError(auth.signIn.password({ email: "a@example.test", password: "x" }), "NETWORK_ERROR", 0);
  });

  it("a malformed sign-in answer is INVALID_RESPONSE", async () => {
    const { auth, cms } = setup();
    cms.overrides.set("/api/v1/auth/login", { status: 200, body: { data: { token: "" } } });
    await expectAuthError(auth.signIn.password({ email: "a@example.test", password: "x" }), "INVALID_RESPONSE");
  });
});

describe("auth client — session, sign-out, factors", () => {
  async function signedIn() {
    const ctx = setup();
    ctx.cms.addUser("a@example.test");
    await ctx.auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    return ctx;
  }

  it("restores a stored session in a new client", async () => {
    const { storage, cms } = await signedIn();
    const again = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage, crossTab: false });
    const seen: AuthChangeEvent[] = [];
    again.onAuthStateChange((e) => seen.push(e));
    await again.ready;
    await Promise.resolve();
    expect(again.getState().status).toBe("signed_in");
    expect(seen).toEqual(["INITIAL_SESSION"]);
  });

  it("getUser asks the CMS; NO_SESSION when signed out", async () => {
    const { auth } = await signedIn();
    await expect(auth.getUser()).resolves.toMatchObject({ email: "a@example.test", isFrontendUser: true });
    await auth.signOut();
    await expectAuthError(auth.getUser(), "NO_SESSION", 401);
  });

  it("signOut (local) revokes the refresh token and drops the session even if the server is down", async () => {
    const { auth, cms, storage } = await signedIn();
    const rt = auth.getState().session!.refreshToken;
    await auth.signOut();
    expect(cms.calls.at(-1)).toMatchObject({ path: "/api/v1/auth/logout", body: { refreshToken: rt } });
    expect(cms.liveRefreshTokens()).toHaveLength(0);
    expect(storage.data.size).toBe(0);

    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    cms.overrides.set("/api/v1/auth/logout", { status: 503, body: { errors: [{ code: "UNAVAILABLE", message: "down" }] } });
    await expect(auth.signOut()).resolves.toBeUndefined();
    expect(auth.getState().status).toBe("signed_out");
  });

  it("signOut global and others", async () => {
    const { auth, cms } = await signedIn();
    await auth.signOut({ scope: "others" });
    expect(cms.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/v1/me/sessions?scope=others" });
    expect(auth.getState().status).toBe("signed_in");
    await auth.signOut({ scope: "global" });
    expect(cms.calls.at(-1)).toMatchObject({ method: "DELETE", path: "/api/v1/me/sessions?scope=all" });
    expect(auth.getState().status).toBe("signed_out");
  });

  it("TOTP enrol → confirm (adopts the upgraded session) → regenerate → disable (signs out)", async () => {
    const { auth, cms, events } = await signedIn();
    await expectAuthError(auth.mfa.totp.enroll({ password: "wrong" }), "INVALID_CREDENTIALS", 401);
    expect(cms.stats.refreshes).toBe(0);
    const { secret, otpauthUrl } = await auth.mfa.totp.enroll({ password: "Secret-pass-1" });
    expect(otpauthUrl).toMatch(/^otpauth:/);
    const before = auth.getState().session!.refreshToken;
    const { recoveryCodes } = await auth.mfa.totp.confirm({ secret, code: "123456" });
    expect(recoveryCodes).toEqual(["ABCD-EFGH-JKLM"]);
    expect(auth.getState().session!.refreshToken).not.toBe(before);
    expect(auth.getState().session!.user?.email).toBe("a@example.test");
    expect(events.at(-1)?.[0]).toBe("USER_UPDATED");
    await expect(auth.mfa.totp.status()).resolves.toMatchObject({ enabled: true });
    await expect(auth.mfa.recoveryCodes.regenerate({ password: "Secret-pass-1", code: "123456" })).resolves.toEqual({
      recoveryCodes: ["NEW1-NEW1-NEW1"],
    });
    await auth.mfa.totp.disable({ password: "Secret-pass-1", code: "123456" });
    expect(auth.getState().status).toBe("signed_out");
  });

  it("passkeys: register, list, rename, remove (last factor signs out)", async () => {
    const { auth } = await signedIn();
    const { passkey, recoveryCodes } = await auth.mfa.passkeys.register({ password: "Secret-pass-1", name: "Laptop" });
    expect(webauthn.create).toHaveBeenCalledWith(expect.objectContaining({ challenge: "Y2hhbA" }));
    expect(recoveryCodes).toEqual(["PKRC-PKRC-PKRC"]);
    expect((await auth.mfa.passkeys.list()).passkeys).toHaveLength(1);
    await expect(auth.mfa.passkeys.rename(passkey.id, "Work laptop")).resolves.toMatchObject({ name: "Work laptop" });
    await expect(auth.mfa.recoveryCodes.regenerateForPasskeys({ password: "Secret-pass-1" })).resolves.toEqual({ recoveryCodes: ["PK2-PK2-PK2"] });
    const out = await auth.mfa.passkeys.remove(passkey.id, { password: "Secret-pass-1" });
    expect(out).toEqual({ deleted: true, signedOut: true });
    expect(auth.getState().status).toBe("signed_out");
  });

  it("setSession adopts tokens obtained elsewhere", async () => {
    const { auth, cms } = setup();
    cms.addUser("x@example.test");
    const other = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage(), crossTab: false });
    const r = await other.signIn.password({ email: "x@example.test", password: "Secret-pass-1" });
    if (r.status !== "signed_in") throw new Error();
    await auth.setSession({ accessToken: r.session.accessToken, refreshToken: r.session.refreshToken });
    await expect(auth.getUser()).resolves.toMatchObject({ email: "x@example.test" });
  });
});

describe("auth.fetch", () => {
  it("adds the bearer for the CMS origin only, and plugs into createLumiClient", async () => {
    const { auth, cms } = setup();
    cms.addUser("a@example.test");
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    const token = auth.getState().session!.accessToken;

    await auth.fetch("https://elsewhere.test/x");
    expect(cms.calls.at(-1)!.auth).toBeNull();

    const lumi = createLumiClient({ url: BASE, siteId: SITE, token: "", fetcher: auth.fetch });
    const me = await lumi.rawRequest<{ email: string }>("/api/v1/auth/me");
    expect(me.data.email).toBe("a@example.test");
    expect(cms.calls.at(-1)!.auth).toBe(`Bearer ${token}`);
  });

  it("refreshes once on a 401 and retries with the new token", async () => {
    const { auth, cms } = setup();
    cms.addUser("a@example.test");
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    const stale = auth.getState().session!.accessToken;
    cms.overrides.set("/api/v1/items/posts", { status: 401, body: { errors: [{ code: "UNAUTHENTICATED", message: "x" }] } });
    const res = await auth.fetch(`${BASE}/api/v1/items/posts`, { method: "POST", body: JSON.stringify({ a: 1 }) });
    expect(res.status).toBe(404); // the fake has no items route; what matters is the retry
    const tail = cms.calls.slice(-3).map((c) => c.path);
    expect(tail).toEqual(["/api/v1/items/posts", "/api/v1/auth/refresh", "/api/v1/items/posts"]);
    expect(cms.calls.at(-1)!.auth).not.toBe(`Bearer ${stale}`);
    expect(cms.calls.at(-1)!.body).toEqual({ a: 1 });
  });
});

describe("auth client — servers", () => {
  it("per-request clients in one server process never share a session (no cross-tab channel off the browser)", async () => {
    // Node, Bun and Deno ship a global BroadcastChannel: joining it by default
    // put every client of a site in a process on one channel, so request B
    // adopted the session request A signed in with.
    expect(typeof (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel).toBe("function");
    const cms = fakeCms();
    cms.addUser("alice@example.test");
    const requestA = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage() });
    const requestB = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage() });
    await Promise.all([requestA.ready, requestB.ready]);
    await requestA.signIn.password({ email: "alice@example.test", password: "Secret-pass-1" });
    await new Promise((r) => setTimeout(r, 30));
    expect(requestA.getState().status).toBe("signed_in");
    expect(requestB.getState()).toEqual({ status: "signed_out", session: null });
    requestA.close();
    requestB.close();
  });
});
