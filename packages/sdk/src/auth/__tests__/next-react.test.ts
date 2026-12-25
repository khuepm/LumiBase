import { beforeAll, describe, expect, it, vi } from "vitest";
import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { NextRequest } from "next/server";

import { createAuthMiddleware, createServerAuthClient, getUser, safeNextPath, DEFAULT_SESSION_COOKIE, type CookieStoreLike } from "../../next";
import { AuthProvider, useAuth } from "../../react";
import { createAuthClient } from "../client";
import { bytesToBase64Url } from "../encoding";
import { memoryStorage } from "../storage";
import { BASE, fakeCms, SITE, unsignedJwt } from "./fake-cms";

function cookieJar(): CookieStoreLike & { values: Map<string, { value: string; options?: Record<string, unknown> }> } {
  const values = new Map<string, { value: string; options?: Record<string, unknown> }>();
  return {
    values,
    get: (name) => (values.has(name) ? { value: values.get(name)!.value } : undefined),
    set: (name, value, options) => void values.set(name, { value, options }),
    delete: (name) => void values.delete(name),
  };
}

function record(accessToken: string, refreshToken: string, expiresAt: number | null) {
  return JSON.stringify({
    v: 1,
    skewMs: 0,
    session: { accessToken, refreshToken, expiresAt, refreshTokenExpiresAt: null, user: { id: "u", email: "a@example.test", firstName: null, lastName: null, avatar: null } },
  });
}

function request(path: string, cookie?: string) {
  const headers = new Headers();
  if (cookie) headers.set("cookie", `${DEFAULT_SESSION_COOKIE}=${encodeURIComponent(cookie)}`);
  return new NextRequest(`https://app.example.test${path}`, { headers });
}

describe("@lumibase/sdk/next", () => {
  it("server auth client writes the session to an httpOnly cookie", async () => {
    const cms = fakeCms();
    cms.addUser("a@example.test");
    const jar = cookieJar();
    const auth = createServerAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, cookies: jar, secure: true });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    const cookie = jar.values.get(DEFAULT_SESSION_COOKIE)!;
    expect(JSON.parse(cookie.value).session.refreshToken).toMatch(/^rt_/);
    expect(cookie.options).toMatchObject({ httpOnly: true, secure: true, sameSite: "lax", path: "/" });
    await auth.signOut();
    expect(jar.values.has(DEFAULT_SESSION_COOKIE)).toBe(false);
  });

  it("middleware passes through without a session, redirects on protected paths", async () => {
    const mw = createAuthMiddleware({ url: BASE, siteId: SITE, isProtected: (r) => r.nextUrl.pathname.startsWith("/account") });
    const open = await mw(request("/blog"));
    expect(open.headers.get("x-middleware-next")).toBe("1");
    const blocked = await mw(request("/account/settings?tab=1"));
    expect(blocked.status).toBe(307);
    expect(blocked.headers.get("location")).toBe("https://app.example.test/sign-in?next=%2Faccount%2Fsettings%3Ftab%3D1");
  });

  it("middleware refreshes an expiring session once, for parallel requests too", async () => {
    const cms = fakeCms();
    cms.addUser("a@example.test");
    const signIn = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage(), crossTab: false });
    const r = await signIn.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    if (r.status !== "signed_in") throw new Error();
    const expiring = record(r.session.accessToken, r.session.refreshToken, Math.floor(Date.now() / 1000) + 10);
    const mw = createAuthMiddleware({ url: BASE, siteId: SITE, fetcher: cms.fetcher });
    const responses = await Promise.all(Array.from({ length: 5 }, () => mw(request("/", expiring))));
    expect(cms.stats.refreshes).toBe(1);
    expect(cms.stats.reuseDetected).toBe(0);
    for (const res of responses) {
      const set = res.cookies.get(DEFAULT_SESSION_COOKIE)!;
      expect(JSON.parse(set.value).session.refreshToken).not.toBe(r.session.refreshToken);
      expect(set.httpOnly).toBe(true);
      // The refreshed cookie is also forwarded to this request's server components.
      expect(res.headers.get("x-middleware-override-headers")).toContain("cookie");
    }
  });

  it("middleware drops a session the CMS refuses, and redirects when protected", async () => {
    const cms = fakeCms();
    const dead = record(unsignedJwt({ exp: 1 }), "rt_unknown", 1);
    const mw = createAuthMiddleware({ url: BASE, siteId: SITE, fetcher: cms.fetcher, isProtected: () => true, signInPath: "/login" });
    const res = await mw(request("/account", dead));
    expect(res.status).toBe(307);
    expect(res.headers.get("location")).toContain("/login?next=%2Faccount");
    expect(res.headers.get("set-cookie")).toContain(`${DEFAULT_SESSION_COOKIE}=;`);
  });

  describe("with ES256 verification", () => {
    let token: string;
    let forged: string;
    let jwks: typeof fetch;
    beforeAll(async () => {
      const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])) as CryptoKeyPair;
      const pub = await crypto.subtle.exportKey("jwk", pair.publicKey);
      const enc = (v: unknown) => bytesToBase64Url(new TextEncoder().encode(JSON.stringify(v)));
      const now = Math.floor(Date.now() / 1000);
      const input = `${enc({ alg: "ES256", kid: "k1" })}.${enc({ iss: BASE, aud: "frontend", userId: "usr_9", email: "z@example.test", roles: ["member"], siteId: SITE, iat: now, exp: now + 900 })}`;
      const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, pair.privateKey, new TextEncoder().encode(input));
      token = `${input}.${bytesToBase64Url(sig)}`;
      forged = `${input.split(".")[0]}.${enc({ iss: BASE, aud: "frontend", userId: "admin", iat: now, exp: now + 900 })}.${bytesToBase64Url(sig)}`;
      jwks = vi.fn(async () => new Response(JSON.stringify({ keys: [{ kty: "EC", crv: "P-256", x: pub.x, y: pub.y, kid: "k1", alg: "ES256", use: "sig" }] }))) as unknown as typeof fetch;
    });
    const verify = () => ({ issuer: BASE, audience: "frontend", jwksUrl: `${BASE}/.well-known/jwks.json` });

    it("getUser verifies the cookie's token locally", async () => {
      const jar = cookieJar();
      jar.set!(DEFAULT_SESSION_COOKIE, record(token, "rt", null));
      await expect(getUser({ url: BASE, siteId: SITE, cookies: jar, verify: verify(), fetcher: jwks })).resolves.toMatchObject({
        id: "usr_9",
        email: "z@example.test",
        siteId: SITE,
      });
      jar.set!(DEFAULT_SESSION_COOKIE, record(forged, "rt", null));
      await expect(getUser({ url: BASE, siteId: SITE, cookies: jar, verify: verify(), fetcher: jwks })).resolves.toBeNull();
    });

    it("middleware drops a forged token", async () => {
      const mw = createAuthMiddleware({ url: BASE, siteId: SITE, verify: verify(), fetcher: jwks });
      const ok = await mw(request("/", record(token, "rt", null)));
      expect(ok.headers.get("set-cookie")).toBeNull();
      const bad = await mw(request("/", record(forged, "rt", null)));
      expect(bad.headers.get("set-cookie")).toContain(`${DEFAULT_SESSION_COOKIE}=;`);
    });

    it("middleware keeps the session cookie when the JWKS cannot be reached", async () => {
      // A JWKS outage says nothing about the token: signing everybody out would
      // turn a CMS blip into a forced re-login. Protected paths still fail closed.
      const down = vi.fn(async () => new Response("unavailable", { status: 503 })) as unknown as typeof fetch;
      const mw = createAuthMiddleware({
        url: BASE,
        siteId: SITE,
        verify: { ...verify(), jwksUrl: `${BASE}/outage/jwks.json` },
        fetcher: down,
        isProtected: (r) => r.nextUrl.pathname.startsWith("/account"),
      });
      const open = await mw(request("/", record(token, "rt", null)));
      expect(open.headers.get("set-cookie")).toBeNull();
      const guarded = await mw(request("/account", record(token, "rt", null)));
      expect(guarded.status).toBe(307);
      expect(guarded.headers.get("set-cookie")).toBeNull();

      // A refresh that already rotated the token must reach the browser even
      // when the request is then redirected, or its next request reuses the old one.
      const cms = fakeCms();
      cms.addUser("a@example.test");
      const client = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage(), crossTab: false });
      const r = await client.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
      if (r.status !== "signed_in") throw new Error();
      const routed = (async (input: RequestInfo | URL, init?: RequestInit) =>
        String(input instanceof Request ? input.url : input).includes("/outage/") ? down(input, init) : cms.fetcher(input, init)) as typeof fetch;
      const refreshing = createAuthMiddleware({
        url: BASE,
        siteId: SITE,
        verify: { ...verify(), jwksUrl: `${BASE}/outage/jwks.json` },
        fetcher: routed,
        isProtected: () => true,
      });
      const expiring = record(r.session.accessToken, r.session.refreshToken, Math.floor(Date.now() / 1000) + 10);
      const redirected = await refreshing(request("/account", expiring));
      expect(redirected.status).toBe(307);
      expect(cms.stats.refreshes).toBe(1);
      const set = redirected.cookies.get(DEFAULT_SESSION_COOKIE)!;
      expect(JSON.parse(set.value).session.refreshToken).not.toBe(r.session.refreshToken);
      expect(set.httpOnly).toBe(true);
    });
  });

  it("getUser without verify asks the CMS, and returns null when signed out", async () => {
    const cms = fakeCms();
    cms.addUser("a@example.test");
    const jar = cookieJar();
    const auth = createServerAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, cookies: jar });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    await expect(getUser({ url: BASE, siteId: SITE, cookies: jar, fetcher: cms.fetcher })).resolves.toMatchObject({
      email: "a@example.test",
      roles: ["member"],
    });
    await auth.signOut();
    await expect(getUser({ url: BASE, siteId: SITE, cookies: jar, fetcher: cms.fetcher })).resolves.toBeNull();
  });
});

describe("safeNextPath", () => {
  it("keeps same-app paths", () => {
    expect(safeNextPath("/account?tab=keys#top")).toBe("/account?tab=keys#top");
    expect(safeNextPath("/")).toBe("/");
  });

  it("refuses anything that leaves the app (open redirect)", () => {
    for (const hostile of [
      "https://evil.example/",
      "//evil.example/path",
      "/\\evil.example",
      "\\evil.example",
      "/\t/evil.example",
      "javascript:alert(1)",
      "account",
      "",
      null,
      undefined,
      new File([], "x"),
    ]) {
      expect(safeNextPath(hostile as never)).toBe("/");
    }
    expect(safeNextPath("https://evil.example/", "/account")).toBe("/account");
  });
});

describe("@lumibase/sdk/react", () => {
  it("useAuth reads the client's state through the provider (server render = loading)", () => {
    const auth = createAuthClient({ url: BASE, siteId: SITE, storage: memoryStorage(), crossTab: false });
    function Status() {
      const { status, user } = useAuth();
      return createElement("span", null, `${status}:${user?.email ?? "-"}`);
    }
    expect(renderToString(createElement(AuthProvider, { client: auth }, createElement(Status)))).toBe("<span>loading:-</span>");
  });

  it("useAuth without a provider or client throws a helpful error", () => {
    function Bare() {
      useAuth();
      return null;
    }
    expect(() => renderToString(createElement(Bare))).toThrow(/AuthProvider/);
  });

  it("subscribe/getState drive re-renders: state changes are observable", async () => {
    const cms = fakeCms();
    cms.addUser("a@example.test");
    const auth = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage(), crossTab: false });
    const seen: string[] = [];
    auth.subscribe(() => seen.push(auth.getState().status));
    await auth.ready;
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    await auth.signOut();
    // loading → signed_out (nothing stored) → signed_in → signed_out
    expect(seen).toEqual(["signed_out", "signed_in", "signed_out"]);
  });
});
