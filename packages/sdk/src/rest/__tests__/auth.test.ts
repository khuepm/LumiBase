import { describe, expect, expectTypeOf, it } from "vitest";

import type { AuthRealm as ContractAuthRealm } from "@lumibase/contracts/schemas";

import { createLumiClient, LumiError } from "../../client";
import { legacyRest } from "../legacy";
import {
  auth,
  exchangeSocialCode,
  forgotPassword,
  getCurrentUser,
  getPasswordPolicy,
  login,
  register,
  resendVerification,
  startSocialSignIn,
  type AuthRealm,
  type AuthSession,
} from "../auth";

type Call = { url: string; method: string; body: unknown; auth: string | null; site: string | null };

function server(routes: Record<string, (body: any, call: Call) => Response>) {
  const calls: Call[] = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const h = new Headers(init.headers);
    const call: Call = {
      url,
      method: init.method ?? "GET",
      body: init.body ? JSON.parse(String(init.body)) : undefined,
      auth: h.get("authorization"),
      site: h.get("x-lumi-site"),
    };
    calls.push(call);
    const path = new URL(url).pathname;
    const route = routes[`${call.method} ${path}`];
    return route ? route(call.body, call) : json(404, { errors: [{ code: "NOT_FOUND", message: path }] });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const session = (n: number): AuthSession => ({
  token: `access-${n}`,
  refreshToken: `refresh-${n}`,
  refreshTokenExpiresAt: "2027-03-14T00:00:00.000Z",
  user: { id: "u1", email: "a@example.test", firstName: "A", lastName: null, avatar: null },
});

describe("auth commands", () => {
  it("sends no bearer before sign-in, and the site on every call", async () => {
    const { fetcher, calls } = server({
      "POST /api/v1/auth/register": () => json(202, { data: { status: "pending_verification" } }),
    });
    const c = createLumiClient({ url: "https://cms.example.test/", token: "", siteId: "wordai", fetcher });
    const out = await c.request(register({ email: "a@example.test", password: "Pw-123456789!", firstName: "A" }));
    expect(out.status).toBe("pending_verification");
    expect(calls[0]).toMatchObject({
      url: "https://cms.example.test/api/v1/auth/register",
      method: "POST",
      auth: null,
      site: "wordai",
      body: { email: "a@example.test", password: "Pw-123456789!", firstName: "A" },
    });
  });

  it("normalises login into a session or a second-factor challenge", async () => {
    let mfa = false;
    const { fetcher } = server({
      "POST /api/v1/auth/login": () =>
        json(200, { data: mfa ? { status: "mfa_required", challengeToken: "ch", expiresIn: 300, methods: ["totp"] } : session(1) }),
    });
    const c = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher });
    const ok = await c.request(login({ email: "a@example.test", password: "x" }));
    expect(ok.status).toBe("authenticated");
    if (ok.status === "authenticated") expect(ok.session.token).toBe("access-1");
    mfa = true;
    const challenged = await c.request(login({ email: "a@example.test", password: "x" }));
    expect(challenged).toEqual({ status: "mfa_required", challengeToken: "ch", expiresIn: 300, methods: ["totp"] });
    // Commands never change the client's session.
    expect(c.token).toBe("");
  });

  it("rejects with the server's error code", async () => {
    const { fetcher } = server({
      "POST /api/v1/auth/login": () => json(401, { errors: [{ code: "INVALID_CREDENTIALS", message: "Invalid email or password." }] }),
    });
    const c = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher });
    const err = await c.request(login({ email: "a@example.test", password: "bad" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LumiError);
    expect((err as LumiError).status).toBe(401);
    expect((err as LumiError).body.errors[0].code).toBe("INVALID_CREDENTIALS");
  });
});

describe("auth() plugin", () => {
  it("adopts the session on sign-in, refreshes it on a 401, and drops it on sign-out", async () => {
    let live = "access-1";
    const { fetcher, calls } = server({
      "POST /api/v1/auth/login": () => json(200, { data: session(1) }),
      "POST /api/v1/auth/refresh": (body) =>
        body.refreshToken === "refresh-1" ? ((live = "access-2"), json(200, { data: session(2) })) : json(401, { errors: [{ code: "INVALID_REFRESH_TOKEN", message: "no" }] }),
      "GET /api/v1/auth/me": (_, call) =>
        call.auth === `Bearer ${live}` ? json(200, { data: { userId: "u1", email: "a@example.test", roles: ["sub"], isFrontendUser: true, siteId: "wordai" } }) : json(401, { errors: [{ code: "UNAUTHENTICATED", message: "no" }] }),
      "GET /api/v1/items/lessons": (_, call) =>
        call.auth === `Bearer ${live}` ? json(200, { data: [], meta: {} }) : json(401, { errors: [{ code: "UNAUTHENTICATED", message: "no" }] }),
      "POST /api/v1/auth/logout": () => json(200, { data: { status: "logged_out" } }),
    });
    const sessions: Array<AuthSession | null> = [];
    const refreshed: string[] = [];
    const lumi = createLumiClient({
      url: "https://cms.example.test",
      token: "",
      siteId: "wordai",
      fetcher,
      onTokensRefreshed: (t) => refreshed.push(t.refreshToken),
    })
      .with(legacyRest())
      .with(auth({ onSession: (s) => sessions.push(s) }));

    const result = await lumi.auth.login({ email: "a@example.test", password: "x" });
    expect(result.status).toBe("authenticated");
    expect(lumi.token).toBe("access-1");
    expect(sessions[0]?.refreshToken).toBe("refresh-1");
    expect((await lumi.auth.currentUser()).isFrontendUser).toBe(true);
    // legacyRest()'s auth.me() survives next to the plugin, still returning the envelope.
    expect((await lumi.auth.me()).data.siteId).toBe("wordai");

    // The access token expires server-side: the adopted refresh token renews it.
    live = "expired";
    calls.length = 0;
    // `refresh-1` is the client's refresh token, so this 401 refreshes once and retries.
    await lumi.items("lessons").list();
    expect(calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /api/v1/items/lessons",
      "POST /api/v1/auth/refresh",
      "GET /api/v1/items/lessons",
    ]);
    expect(lumi.token).toBe("access-2");
    expect(refreshed).toEqual(["refresh-2"]);

    await lumi.auth.logout("refresh-2");
    expect(lumi.token).toBe("");
    expect(sessions.at(-1)).toBeNull();
    calls.length = 0;
    await lumi.request(getCurrentUser()).catch(() => undefined);
    expect(calls[0]!.auth).toBeNull();
  });

  it("does not adopt anything while a second factor is pending, then adopts the verified session", async () => {
    const { fetcher, calls } = server({
      "POST /api/v1/auth/login": () => json(200, { data: { status: "mfa_required", challengeToken: "ch", expiresIn: 300, methods: ["totp", "email_otp"] } }),
      "POST /api/v1/auth/verify-totp": (body) => (body.code === "123456" ? json(200, { data: session(5) }) : json(401, { errors: [{ code: "INVALID_CODE", message: "no" }] })),
    });
    const lumi = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher }).with(auth());
    const r = await lumi.auth.login({ email: "a@example.test", password: "x" });
    expect(r.status).toBe("mfa_required");
    expect(lumi.token).toBe("");
    if (r.status !== "mfa_required") throw new Error("expected a challenge");
    await expect(lumi.auth.verifyTotp({ challengeToken: r.challengeToken, code: "000000" })).rejects.toBeInstanceOf(LumiError);
    expect(lumi.token).toBe("");
    await lumi.auth.verifyTotp({ challengeToken: r.challengeToken, code: "123456" });
    expect(lumi.token).toBe("access-5");
    expect(calls.at(-1)!.body).toEqual({ challengeToken: "ch", code: "123456" });
  });

  it("drops the local session even when the server refuses the sign-out", async () => {
    const { fetcher } = server({
      "POST /api/v1/auth/login": () => json(200, { data: session(1) }),
      "POST /api/v1/auth/logout": () => json(500, { errors: [{ code: "INTERNAL", message: "boom" }] }),
    });
    const lumi = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher }).with(auth());
    await lumi.auth.login({ email: "a@example.test", password: "x" });
    await expect(lumi.auth.logout("refresh-1")).rejects.toBeInstanceOf(LumiError);
    expect(lumi.token).toBe("");
  });
});

describe("a 401 from a sign-in route is not an expired session", () => {
  const refused = (code: string) => () => json(401, { errors: [{ code, message: "no" }] });

  it("does not refresh, retry or report the session as ended when the client holds one", async () => {
    const { fetcher, calls } = server({
      "POST /api/v1/auth/login": refused("INVALID_CREDENTIALS"),
      "POST /api/v1/auth/verify-totp": refused("INVALID_CODE"),
      "POST /api/v1/auth/verify-email-otp": refused("INVALID_CODE"),
      "POST /api/v1/auth/refresh": () => json(200, { data: session(2) }),
    });
    let unauthorized = 0;
    const refreshed: string[] = [];
    const lumi = createLumiClient({
      url: "https://cms.example.test",
      token: "access-1",
      refreshToken: "refresh-1",
      siteId: "wordai",
      fetcher,
      onUnauthorized: () => (unauthorized += 1),
      onTokensRefreshed: (t) => refreshed.push(t.refreshToken),
    }).with(auth());

    const attempts = [
      () => lumi.auth.login({ email: "b@example.test", password: "bad" }),
      () => lumi.auth.verifyTotp({ challengeToken: "ch", code: "000000" }),
      () => lumi.auth.verifyEmailOtp({ challengeToken: "ch", code: "000000" }),
    ];
    for (const attempt of attempts) {
      const err = await attempt().catch((e: unknown) => e);
      expect((err as LumiError).status).toBe(401);
    }
    // One request per attempt: the refused credential is never sent twice.
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      "/api/v1/auth/login",
      "/api/v1/auth/verify-totp",
      "/api/v1/auth/verify-email-otp",
    ]);
    expect(unauthorized).toBe(0);
    expect(refreshed).toEqual([]);
    expect(lumi.token).toBe("access-1");
  });

  it("does not call onUnauthorized for a wrong password before any session exists", async () => {
    const { fetcher } = server({ "POST /api/v1/auth/login": refused("INVALID_CREDENTIALS") });
    let unauthorized = 0;
    const lumi = createLumiClient({
      url: "https://cms.example.test",
      token: "",
      siteId: "wordai",
      fetcher,
      onUnauthorized: () => (unauthorized += 1),
    }).with(auth());
    await lumi.auth.login({ email: "a@example.test", password: "bad" }).catch(() => undefined);
    expect(unauthorized).toBe(0);
  });

  it("still reports a refused refresh, and an expired session on any other route", async () => {
    const { fetcher } = server({
      "POST /api/v1/auth/refresh": refused("INVALID_REFRESH_TOKEN"),
      "GET /api/v1/auth/me": refused("UNAUTHENTICATED"),
    });
    let unauthorized = 0;
    const lumi = createLumiClient({
      url: "https://cms.example.test",
      token: "access-1",
      siteId: "wordai",
      fetcher,
      onUnauthorized: () => (unauthorized += 1),
    }).with(auth());
    await lumi.auth.refresh("revoked").catch(() => undefined);
    expect(unauthorized).toBe(1);
    await lumi.auth.currentUser().catch(() => undefined);
    expect(unauthorized).toBe(2);
  });
});

describe("a silent refresh that lands after the session changed", () => {
  function slowRefresh() {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const harness = server({
      "POST /api/v1/auth/logout": () => json(200, { data: { status: "logged_out" } }),
      "POST /api/v1/auth/login": () => json(200, { data: session(7) }),
      "GET /api/v1/auth/me": (_, call) =>
        call.auth === "Bearer access-7"
          ? json(200, { data: { userId: "u7", email: "b@example.test", roles: [], isFrontendUser: true, siteId: "wordai" } })
          : json(401, { errors: [{ code: "UNAUTHENTICATED", message: "no" }] }),
    });
    const fetcher = (async (url: string, init?: RequestInit) => {
      if (new URL(url).pathname === "/api/v1/auth/refresh") {
        await gate;
        return json(200, { data: session(2) });
      }
      return harness.fetcher(url, init);
    }) as unknown as typeof fetch;
    return { fetcher, release, calls: harness.calls };
  }
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

  it("does not bring a signed-out session back", async () => {
    const { fetcher, release } = slowRefresh();
    let unauthorized = 0;
    const refreshed: string[] = [];
    const lumi = createLumiClient({
      url: "https://cms.example.test",
      token: "access-1",
      refreshToken: "refresh-1",
      siteId: "wordai",
      fetcher,
      onUnauthorized: () => (unauthorized += 1),
      onTokensRefreshed: (t) => refreshed.push(t.refreshToken),
    }).with(auth());

    const pending = lumi.auth.currentUser().catch((e: unknown) => e); // 401, refresh in flight
    await tick();
    await lumi.auth.logout();
    release();
    expect(((await pending) as LumiError).status).toBe(401);
    expect(lumi.token).toBe("");
    expect(lumi.refreshToken).toBeUndefined();
    // The abandoned session's tokens are not handed out, and its 401 is not this session's.
    expect(refreshed).toEqual([]);
    expect(unauthorized).toBe(0);
  });

  it("does not put the previous user's token on a client that signed in as someone else", async () => {
    const { fetcher, release } = slowRefresh();
    const lumi = createLumiClient({
      url: "https://cms.example.test",
      token: "access-1",
      refreshToken: "refresh-1",
      siteId: "wordai",
      fetcher,
    }).with(auth());

    const pending = lumi.auth.currentUser().catch(() => undefined);
    await tick();
    await lumi.auth.login({ email: "b@example.test", password: "x" });
    release();
    await pending;
    expect(lumi.token).toBe("access-7");
    expect(lumi.refreshToken).toBe("refresh-7");
    // The new session refreshes on its own: it does not wait on the old one's refresh.
    expect((await lumi.auth.currentUser()).userId).toBe("u7");
  });
});

describe("sign-out and persistence", () => {
  it("revokes the refresh token the client holds when none is passed", async () => {
    const { fetcher, calls } = server({
      "POST /api/v1/auth/login": () => json(200, { data: session(1) }),
      "POST /api/v1/auth/logout": () => json(200, { data: { status: "logged_out" } }),
    });
    const lumi = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher }).with(auth());
    await lumi.auth.login({ email: "a@example.test", password: "x" });
    await lumi.auth.logout();
    expect(calls.at(-1)!.body).toEqual({ refreshToken: "refresh-1" });
    await lumi.auth.login({ email: "a@example.test", password: "x" });
    await lumi.auth.logout("refresh-other");
    expect(calls.at(-1)!.body).toEqual({ refreshToken: "refresh-other" });
  });

  it("adopts the rotated pair on refresh()", async () => {
    const { fetcher } = server({ "POST /api/v1/auth/refresh": () => json(200, { data: session(2) }) });
    const sessions: Array<AuthSession | null> = [];
    const lumi = createLumiClient({ url: "https://cms.example.test", token: "access-1", siteId: "wordai", fetcher }).with(
      auth({ onSession: (s) => sessions.push(s) }),
    );
    await lumi.auth.refresh("refresh-1");
    expect(lumi.token).toBe("access-2");
    expect(lumi.refreshToken).toBe("refresh-2");
    expect(sessions.map((s) => s?.refreshToken)).toEqual(["refresh-2"]);
  });

  it("completes sign-in and sign-out when onSession throws", async () => {
    const { fetcher } = server({
      "POST /api/v1/auth/login": () => json(200, { data: session(1) }),
      "POST /api/v1/auth/logout": () => json(200, { data: { status: "logged_out" } }),
    });
    const lumi = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher }).with(
      auth({
        onSession: () => {
          throw new Error("storage is full");
        },
      }),
    );
    const result = await lumi.auth.login({ email: "a@example.test", password: "x" });
    expect(result.status).toBe("authenticated");
    expect(lumi.token).toBe("access-1");
    await expect(lumi.auth.logout()).resolves.toBeUndefined();
    expect(lumi.token).toBe("");
  });
});

describe("captcha (bot protection)", () => {
  it("reads the site key and actions from the password policy, and sends captchaToken", async () => {
    const { fetcher, calls } = server({
      "GET /api/v1/auth/password-policy": () =>
        json(200, {
          data: {
            minLength: 12,
            captcha: { provider: "turnstile", siteKey: "0x4AAAAAAA-k", actions: { register: "register", login: "login" } },
          },
        }),
      "POST /api/v1/auth/register": () => json(202, { data: { status: "pending_verification" } }),
      "POST /api/v1/auth/login": () => json(200, { data: session(1) }),
      "POST /api/v1/auth/resend-verification": () => json(202, { data: { status: "sent" } }),
      "POST /api/v1/auth/forgot-password": () => json(202, { data: { status: "reset_requested" } }),
    });
    const c = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "s", fetcher });
    const policy = await c.request(getPasswordPolicy());
    expect(policy.captcha?.actions.login).toBe("login");
    expect(policy.captcha?.siteKey).toBe("0x4AAAAAAA-k");

    await c.request(register({ email: "a@example.test", password: "Pw-123456789!", captchaToken: "t1" }));
    await c.request(login({ email: "a@example.test", password: "Pw-123456789!", captchaToken: "t2" }));
    await c.request(forgotPassword("a@example.test", undefined, { captchaToken: "t3" }));
    await c.request(forgotPassword("a@example.test"));
    await c.request(resendVerification("a@example.test", { captchaToken: "t4" }));
    await c.request(resendVerification("a@example.test"));
    expect(calls.slice(1).map((call) => call.body)).toEqual([
      { email: "a@example.test", password: "Pw-123456789!", captchaToken: "t1" },
      { email: "a@example.test", password: "Pw-123456789!", captchaToken: "t2" },
      { email: "a@example.test", captchaToken: "t3" },
      { email: "a@example.test" },
      { email: "a@example.test", captchaToken: "t4" },
      { email: "a@example.test" },
    ]);
  });
});

describe("plugin order", () => {
  it("keeps both auth namespaces whichever plugin comes first", () => {
    const { fetcher } = server({});
    const a = createLumiClient({ url: "https://x.test", token: "", siteId: "s", fetcher }).with(auth()).with(legacyRest());
    const b = createLumiClient({ url: "https://x.test", token: "", siteId: "s", fetcher }).with(legacyRest()).with(auth());
    for (const c of [a, b]) {
      expect(typeof c.auth.me).toBe("function");
      expect(typeof c.auth.login).toBe("function");
    }
  });
});

describe("auth types mirror @lumibase/contracts", () => {
  it("AuthRealm", () => {
    expectTypeOf<AuthRealm>().toEqualTypeOf<ContractAuthRealm>();
  });
});

describe("social sign-in", () => {
  const challenge = { status: "mfa_required", challengeToken: "ch", expiresIn: 300, methods: ["totp"] };

  it("starts with the client's PKCE challenge and returns the provider URL", async () => {
    const { fetcher, calls } = server({
      "POST /api/v1/auth/social/google/start": () =>
        json(200, { data: { authorizationUrl: "https://accounts.google.com/o?x=1", expiresIn: 600 } }),
    });
    const c = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher });
    const out = await c.request(
      startSocialSignIn("google", { redirectUri: "https://app.example.test/cb", codeChallenge: "c".repeat(43), state: "s" }),
    );
    expect(out.authorizationUrl).toContain("accounts.google.com");
    expect(calls[0]!.body).toEqual({
      redirectUri: "https://app.example.test/cb",
      codeChallenge: "c".repeat(43),
      state: "s",
      codeChallengeMethod: "S256",
    });
  });

  it("surfaces the exchange's MFA challenge exactly like login", async () => {
    let mfa = true;
    const { fetcher, calls } = server({
      "POST /api/v1/auth/social/exchange": () => json(200, { data: mfa ? challenge : session(2) }),
    });
    const c = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher });
    expect(await c.request(exchangeSocialCode({ code: "one-time", codeVerifier: "v" }))).toEqual(challenge);
    expect(calls[0]!.body).toEqual({ code: "one-time", codeVerifier: "v" });
    mfa = false;
    const ok = await c.request(exchangeSocialCode({ code: "one-time-2", codeVerifier: "v" }));
    expect(ok.status).toBe("authenticated");
    expect(c.token).toBe("");
  });

  it("the plugin adopts nothing on a challenge, then the session once the factor is verified", async () => {
    const seen: Array<AuthSession | null> = [];
    const { fetcher, calls } = server({
      "POST /api/v1/auth/social/exchange": () => json(200, { data: challenge }),
      "POST /api/v1/auth/verify-totp": () => json(200, { data: session(3) }),
    });
    const lumi = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "wordai", fetcher }).with(
      auth({ onSession: (s) => seen.push(s) }),
    );
    const result = await lumi.auth.exchangeSocialCode({ code: "one-time", codeVerifier: "v" });
    expect(result.status).toBe("mfa_required");
    expect(lumi.token).toBe("");
    expect(seen).toEqual([]);
    if (result.status !== "mfa_required") throw new Error("expected a challenge");
    await lumi.auth.verifyTotp({ challengeToken: result.challengeToken, code: "123456" });
    expect(lumi.token).toBe("access-3");
    expect(seen).toHaveLength(1);
    expect(calls[1]!.body).toEqual({ challengeToken: "ch", code: "123456" });
  });
});
