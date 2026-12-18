/**
 * An in-memory stand-in for the CMS auth routes, faithful where the client's
 * correctness depends on it: refresh tokens are single-use, and presenting a
 * rotated one revokes the whole family (reuse detection), exactly like
 * `apps/cms/src/services/auth/refresh-token.ts`. Tests assert `reuseDetected`
 * stays 0 — a client that ever sends a rotated token fails loudly.
 */

import { bytesToBase64Url } from "../encoding";

export const SITE = "site_1";
export const BASE = "https://cms.example.test";

function b64json(value: unknown): string {
  return bytesToBase64Url(new TextEncoder().encode(JSON.stringify(value)));
}

export function unsignedJwt(claims: Record<string, unknown>): string {
  return `${b64json({ alg: "ES256", kid: "k1", typ: "JWT" })}.${b64json(claims)}.c2ln`;
}

interface User {
  id: string;
  email: string;
  password: string;
  verified: boolean;
  totp: boolean;
  passkeys: Array<{ id: string; name: string }>;
  tokenVersion: number;
}

interface RefreshRow {
  family: string;
  userId: string;
  revoked: boolean;
}

export interface FakeCmsOptions {
  /** Server clock (ms). The client may run with a different one. */
  now?: () => number;
  accessTtlSeconds?: number;
  /** Delay (ms) before answering /refresh, to widen race windows. */
  refreshDelayMs?: number;
}

export function fakeCms(options: FakeCmsOptions = {}) {
  const now = options.now ?? Date.now;
  const ttl = options.accessTtlSeconds ?? 900;
  const users = new Map<string, User>();
  const refresh = new Map<string, RefreshRow>();
  const challenges = new Map<string, string>();
  const socialStarts = new Map<string, { challenge: string; state: string }>();
  const socialResults = new Map<string, { challenge: string; userId: string }>();
  const calls: Array<{ method: string; path: string; body: unknown; auth: string | null }> = [];
  let seq = 0;
  const stats = { refreshes: 0, reuseDetected: 0 };
  /** Force the next answer for a path (status + body). */
  const overrides = new Map<string, { status: number; body: unknown }>();

  // Unique across instances: `@lumibase/sdk/next` de-duplicates refreshes by token in module state.
  const tag = Math.random().toString(36).slice(2, 8);
  const id = (p: string) => `${p}_${tag}${++seq}`;

  function addUser(email: string, password = "Secret-pass-1", extra: Partial<User> = {}): User {
    const user: User = { id: id("usr"), email, password, verified: true, totp: false, passkeys: [], tokenVersion: 0, ...extra };
    users.set(email, user);
    return user;
  }

  function accessToken(user: User, family: string): string {
    const iat = Math.floor(now() / 1000);
    return unsignedJwt({
      userId: user.id,
      email: user.email,
      roles: ["member"],
      siteId: SITE,
      sid: family,
      tokenVersion: user.tokenVersion,
      aud: "frontend",
      // Unique per mint, so a test can tell two tokens of one second apart.
      jti: id("jti"),
      iat,
      exp: iat + ttl,
    });
  }

  function issue(user: User, family = id("fam")) {
    const token = id("rt");
    refresh.set(token, { family, userId: user.id, revoked: false });
    return {
      token: accessToken(user, family),
      refreshToken: token,
      refreshTokenExpiresAt: new Date(now() + 30 * 86_400_000).toISOString(),
    };
  }

  function session(user: User) {
    return { ...issue(user), user: { id: user.id, email: user.email, firstName: null, lastName: null, avatar: null } };
  }

  function revokeFamily(family: string) {
    for (const row of refresh.values()) if (row.family === family) row.revoked = true;
  }

  function userById(userId: string) {
    return [...users.values()].find((u) => u.id === userId);
  }

  /** The bearer's user if the access token is live (family not revoked, version current). */
  function principal(auth: string | null): User | null {
    if (!auth?.startsWith("Bearer ")) return null;
    try {
      const claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(auth.slice(7).split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0)))) as Record<string, unknown>;
      if ((claims.exp as number) * 1000 <= now()) return null;
      const live = [...refresh.values()].some((r) => r.family === claims.sid && !r.revoked);
      const user = userById(String(claims.userId));
      if (!live || !user || user.tokenVersion !== claims.tokenVersion) return null;
      return user;
    } catch {
      return null;
    }
  }

  const json = (status: number, body: unknown) =>
    new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const ok = (data: unknown, status = 200) => json(status, { data });
  const err = (status: number, code: string, message = code) => json(status, { errors: [{ code, message }] });

  async function s256(verifier: string) {
    return bytesToBase64Url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  }

  async function handle(method: string, path: string, body: Record<string, unknown>, auth: string | null, site: string | null): Promise<Response> {
    if (site !== SITE) return err(404, "SITE_NOT_FOUND");
    const forced = overrides.get(path);
    if (forced) {
      overrides.delete(path);
      return json(forced.status, forced.body);
    }
    const me = principal(auth);
    const needMe = () => (me ? null : err(401, "UNAUTHENTICATED"));
    const p = path.split("?")[0]!;

    switch (`${method} ${p}`) {
      case "POST /api/v1/auth/register": {
        if (!users.has(String(body.email))) addUser(String(body.email), String(body.password), { verified: false });
        return ok({ status: "pending_verification" }, 201);
      }
      case "POST /api/v1/auth/verify-email":
        return body.token === "verify-ok" ? ok({ status: "verified" }) : err(400, "INVALID_TOKEN");
      case "POST /api/v1/auth/resend-verification":
        return ok({ status: "sent" });
      case "GET /api/v1/auth/password-policy":
        return ok({ minLength: 10, realm: new URL(`${BASE}${path}`).searchParams.get("realm") });
      case "POST /api/v1/auth/forgot-password":
        return ok({ status: "requested" });
      case "POST /api/v1/auth/reset-password":
        return body.token === "reset-ok" ? ok({ status: "reset" }) : err(400, "INVALID_TOKEN");
      case "POST /api/v1/auth/login": {
        const user = users.get(String(body.email));
        if (!user || user.password !== body.password) return err(401, "INVALID_CREDENTIALS");
        if (!user.verified) return err(403, "ACCOUNT_DISABLED");
        if (user.totp || user.passkeys.length) {
          const challengeToken = id("chal");
          challenges.set(challengeToken, user.id);
          return ok({
            status: "mfa_required",
            challengeToken,
            expiresIn: 300,
            methods: [...(user.totp ? ["totp"] : []), ...(user.passkeys.length ? ["webauthn"] : []), "email_otp"],
          });
        }
        return ok(session(user));
      }
      case "POST /api/v1/auth/verify-totp": {
        const userId = challenges.get(String(body.challengeToken));
        if (!userId) return err(401, "INVALID_TOKEN");
        // Single-use, like the CMS: any attempt spends the challenge.
        challenges.delete(String(body.challengeToken));
        const good = body.code === "123456" || body.recoveryCode === "ABCD-EFGH-JKLM";
        if (!good) return err(401, "INVALID_CODE");
        return ok(session(userById(userId)!));
      }
      case "POST /api/v1/auth/email-otp/send":
        return challenges.has(String(body.challengeToken)) ? ok({ status: "sent", expiresIn: 600 }, 202) : err(401, "INVALID_TOKEN");
      case "POST /api/v1/auth/verify-email-otp": {
        const userId = challenges.get(String(body.challengeToken));
        if (!userId) return err(401, "INVALID_TOKEN");
        challenges.delete(String(body.challengeToken));
        if (body.code !== "654321") return err(401, "INVALID_CODE");
        return ok(session(userById(userId)!));
      }
      case "POST /api/v1/auth/otp/request":
        return ok({ status: "requested" }, 202);
      case "POST /api/v1/auth/otp/verify": {
        const user = users.get(String(body.email));
        if (!user || body.code !== "111111") return err(401, "INVALID_CODE");
        return ok(session(user));
      }
      case "POST /api/v1/auth/magic-link/request":
        return String(body.redirectUrl).startsWith("https://app.example.test/")
          ? ok({ status: "requested" }, 202)
          : err(400, "REDIRECT_NOT_ALLOWED");
      case "POST /api/v1/auth/magic-link/verify": {
        const user = [...users.values()][0];
        if (body.token !== "link-token-0123456789" || !user) return err(401, "MAGIC_LINK_INVALID");
        return ok(session(user));
      }
      case "GET /api/v1/auth/social/providers":
        return ok([{ provider: "google" }]);
      case "POST /api/v1/auth/social/google/start": {
        if (body.codeChallengeMethod !== "S256" || typeof body.codeChallenge !== "string") return err(400, "VALIDATION");
        if (body.redirectUri !== "https://app.example.test/callback") return err(400, "REDIRECT_URI_NOT_ALLOWED");
        const state = id("state");
        socialStarts.set(state, { challenge: body.codeChallenge, state: String(body.state) });
        return ok({ authorizationUrl: `https://accounts.example.test/auth?state=${state}`, expiresIn: 600 });
      }
      case "POST /api/v1/auth/social/exchange": {
        const result = socialResults.get(String(body.code));
        if (!result) return err(400, "SOCIAL_CODE_INVALID");
        socialResults.delete(String(body.code));
        if ((await s256(String(body.codeVerifier))) !== result.challenge) return err(400, "SOCIAL_PKCE_MISMATCH");
        return ok(session(userById(result.userId)!));
      }
      case "POST /api/v1/auth/passkey/options": {
        const ceremonyId = id("ceremony-0123456789");
        return ok({ ceremonyId, options: { challenge: "Y2hhbGxlbmdl", rpId: "app.example.test", userVerification: "preferred", realm: body.realm ?? null } });
      }
      case "POST /api/v1/auth/passkey/verify": {
        const response = body.response as { id?: string } | undefined;
        if (response?.id !== "cred-1") return err(401, "INVALID_PASSKEY");
        if (body.challengeToken) {
          const userId = challenges.get(String(body.challengeToken));
          if (!userId) return err(401, "INVALID_TOKEN");
          challenges.delete(String(body.challengeToken));
          return ok(session(userById(userId)!));
        }
        return ok(session([...users.values()][0]!));
      }
      case "POST /api/v1/auth/refresh": {
        stats.refreshes += 1;
        if (options.refreshDelayMs) await new Promise((r) => setTimeout(r, options.refreshDelayMs));
        const row = refresh.get(String(body.refreshToken));
        if (!row) return err(401, "INVALID_REFRESH_TOKEN");
        if (row.revoked) {
          stats.reuseDetected += 1;
          revokeFamily(row.family);
          return err(401, "INVALID_REFRESH_TOKEN");
        }
        row.revoked = true;
        const { token, refreshToken, refreshTokenExpiresAt } = issue(userById(row.userId)!, row.family);
        return ok({ token, refreshToken, refreshTokenExpiresAt });
      }
      case "POST /api/v1/auth/logout": {
        const row = refresh.get(String(body.refreshToken));
        if (row) revokeFamily(row.family);
        return ok({ status: "logged_out" });
      }
      case "GET /api/v1/auth/me":
        return needMe() ?? ok({ logtoId: me!.id, userId: me!.id, email: me!.email, roles: ["member"], isFrontendUser: true, siteId: SITE });
      case "DELETE /api/v1/me/sessions": {
        const denied = needMe();
        if (denied) return denied;
        const scope = new URL(`${BASE}${path}`).searchParams.get("scope");
        for (const row of refresh.values()) if (row.userId === me!.id && scope === "all") row.revoked = true;
        return ok({ status: scope === "all" ? "all_sessions_revoked" : "other_sessions_revoked", revoked: 1 });
      }
      case "POST /api/v1/me/change-password": {
        const denied = needMe();
        if (denied) return denied;
        if (body.currentPassword !== me!.password) return err(401, "INVALID_CREDENTIALS");
        me!.password = String(body.newPassword);
        me!.tokenVersion += 1;
        for (const row of refresh.values()) if (row.userId === me!.id) row.revoked = true;
        return ok({ status: "password_changed" });
      }
      case "GET /api/v1/me/tfa":
        return needMe() ?? ok({ enabled: me!.totp, enrolledAt: null, recoveryCodesRemaining: me!.totp ? 10 : 0 });
      case "POST /api/v1/me/tfa/setup":
        return needMe() ?? (body.password === me!.password ? ok({ secret: "JBSWY3DPEHPK3PXP", otpauthUrl: "otpauth://totp/x" }) : err(401, "INVALID_CREDENTIALS"));
      case "POST /api/v1/me/tfa/confirm": {
        const denied = needMe();
        if (denied) return denied;
        if (body.code !== "123456") return err(400, "INVALID_CODE");
        me!.totp = true;
        const fam = [...refresh.values()].find((r) => r.userId === me!.id && !r.revoked)!.family;
        revokeFamily(fam);
        const upgraded = issue(me!, fam);
        return ok({ recoveryCodes: ["ABCD-EFGH-JKLM"], session: upgraded });
      }
      case "POST /api/v1/me/tfa/recovery-codes":
        return needMe() ?? ok({ recoveryCodes: ["NEW1-NEW1-NEW1"] });
      case "DELETE /api/v1/me/tfa": {
        const denied = needMe();
        if (denied) return denied;
        me!.totp = false;
        me!.tokenVersion += 1;
        return ok({ disabled: true });
      }
      case "GET /api/v1/me/passkeys":
        return needMe() ?? ok({ passkeys: me!.passkeys, recoveryCodesRemaining: 0, totpEnabled: me!.totp, available: true });
      case "POST /api/v1/me/passkeys/registration-options":
        return needMe() ?? ok({
          ceremonyId: "ceremony-reg-0123456789",
          options: { challenge: "Y2hhbA", rp: { name: "App" }, user: { id: "dXNy", name: "a", displayName: "a" }, pubKeyCredParams: [{ type: "public-key", alg: -7 }] },
        });
      case "POST /api/v1/me/passkeys": {
        const denied = needMe();
        if (denied) return denied;
        const passkey = { id: id("pk"), name: String(body.name ?? "Passkey") };
        me!.passkeys.push(passkey);
        return ok({ passkey, recoveryCodes: ["PKRC-PKRC-PKRC"], session: null }, 201);
      }
      case "POST /api/v1/me/passkeys/recovery-codes":
        return needMe() ?? ok({ recoveryCodes: ["PK2-PK2-PK2"] });
    }
    const pk = /^\/api\/v1\/me\/passkeys\/([^/]+)$/.exec(p);
    if (pk && me) {
      const idx = me.passkeys.findIndex((k) => k.id === decodeURIComponent(pk[1]!));
      if (idx < 0) return err(404, "NOT_FOUND");
      if (method === "PATCH") {
        me.passkeys[idx]!.name = String(body.name);
        return ok(me.passkeys[idx]);
      }
      if (method === "DELETE") {
        me.passkeys.splice(idx, 1);
        const signedOut = me.passkeys.length === 0 && !me.totp;
        if (signedOut) me.tokenVersion += 1;
        return ok({ deleted: true, signedOut });
      }
    }
    if (pk) return err(401, "UNAUTHENTICATED");
    return err(404, "NOT_FOUND");
  }

  const fetcher = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const text = request.body ? await request.text() : "";
    const body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
    const auth = request.headers.get("authorization");
    calls.push({ method: request.method, path: url.pathname + url.search, body, auth });
    if (url.origin !== BASE) return new Response("other origin", { status: 200 });
    return handle(request.method, url.pathname + url.search, body, auth, request.headers.get("x-lumi-site"));
  };

  return {
    fetcher: fetcher as typeof fetch,
    calls,
    stats,
    users,
    refresh,
    overrides,
    addUser,
    /** Simulate the provider bouncing back to the CMS callback: mints the one-time code. */
    completeSocial(authorizationUrl: string, userId: string): { code: string; state: string } {
      const providerState = new URL(authorizationUrl).searchParams.get("state")!;
      const start = socialStarts.get(providerState)!;
      const code = id("code");
      socialResults.set(code, { challenge: start.challenge, userId });
      return { code, state: start.state };
    },
    liveRefreshTokens: () => [...refresh.entries()].filter(([, r]) => !r.revoked).map(([t]) => t),
  };
}
