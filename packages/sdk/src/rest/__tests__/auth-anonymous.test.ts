import { describe, expect, it } from "vitest";

import { createLumiClient, LumiError } from "../../client";
import { auth, signInAnonymously, type AuthSession } from "../auth";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const session = (n: number, email = "anon-x@no-email.lumibase.invalid"): AuthSession => ({
  token: `access-${n}`,
  refreshToken: `refresh-${n}`,
  user: { id: "u-guest", email, firstName: null, lastName: null, avatar: null },
});

function server(routes: Record<string, (body: any, authz: string | null) => Response>) {
  const calls: Array<{ path: string; body: unknown; auth: string | null }> = [];
  const fetcher = (async (url: string, init: RequestInit = {}) => {
    const path = new URL(url).pathname;
    const authz = new Headers(init.headers).get("authorization");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ path, body, auth: authz });
    const route = routes[`${init.method ?? "GET"} ${path}`];
    return route ? route(body, authz) : json(404, { errors: [{ code: "NOT_FOUND", message: path }] });
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

describe("guest (anonymous) accounts", () => {
  it("signs in a guest, then upgrades the SAME account by emailed code and adopts the new session", async () => {
    const sessions: Array<AuthSession | null> = [];
    const { fetcher, calls } = server({
      "POST /api/v1/auth/anonymous": () => json(200, { data: session(1) }),
      "GET /api/v1/me/anonymous": () => json(200, { data: { isAnonymous: true, expiresAt: "2026-12-24T00:00:00.000Z" } }),
      "POST /api/v1/me/anonymous/upgrade/email": () => json(202, { data: { status: "code_sent", expiresIn: 600 } }),
      "POST /api/v1/me/anonymous/upgrade/email/verify": () => json(200, { data: session(2, "ann@example.test") }),
    });
    const lumi = createLumiClient({ url: "https://cms.example.test", token: "", siteId: "s1", fetcher }).with(
      auth({ onSession: (s) => sessions.push(s) }),
    );

    const guest = await lumi.auth.signInAnonymously({ captchaToken: "cap-1" });
    expect(guest.user?.id).toBe("u-guest");
    expect(calls[0]).toMatchObject({ path: "/api/v1/auth/anonymous", body: { captchaToken: "cap-1" }, auth: null });
    expect(lumi.token).toBe("access-1");

    expect(await lumi.auth.anonymousStatus()).toEqual({ isAnonymous: true, expiresAt: "2026-12-24T00:00:00.000Z" });
    expect((await lumi.auth.startAnonymousUpgrade({ email: "ann@example.test", password: "Pw-123456789!" })).status).toBe("code_sent");
    expect(calls[2]).toMatchObject({ auth: "Bearer access-1", body: { email: "ann@example.test", password: "Pw-123456789!" } });

    const upgraded = await lumi.auth.verifyAnonymousUpgrade("123456");
    expect(upgraded.user).toMatchObject({ id: "u-guest", email: "ann@example.test" });
    expect(lumi.token).toBe("access-2");
    expect(sessions.map((s) => s?.token)).toEqual(["access-1", "access-2"]);
  });

  it("surfaces ANONYMOUS_DISABLED and UPGRADE_REFUSED as LumiErrors", async () => {
    const { fetcher } = server({
      "POST /api/v1/auth/anonymous": () => json(404, { errors: [{ code: "ANONYMOUS_DISABLED", message: "off" }] }),
      "POST /api/v1/me/anonymous/upgrade/email/verify": () => json(409, { errors: [{ code: "UPGRADE_REFUSED", message: "no" }] }),
    });
    const c = createLumiClient({ url: "https://cms.example.test", token: "t", siteId: "s1", fetcher }).with(auth());
    const off = await c.request(signInAnonymously()).catch((e: unknown) => e);
    expect((off as LumiError).body.errors[0].code).toBe("ANONYMOUS_DISABLED");
    const refused = await c.auth.verifyAnonymousUpgrade("123456").catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(LumiError);
    expect((refused as LumiError).status).toBe(409);
    expect(c.token).toBe("t");
  });
});
