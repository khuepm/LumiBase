import { afterEach, describe, expect, it, vi } from "vitest";

import { createAuthClient, type AuthChangeEvent, type AuthClientOptions } from "../client";
import { memoryStorage, type AuthStorage } from "../storage";
import { BASE, fakeCms, SITE } from "./fake-cms";

/** Two "tabs" share one localStorage-like store. */
function sharedStorage(): AuthStorage & { data: Map<string, string> } {
  const inner = memoryStorage();
  return { ...inner, data: inner.data, shared: true };
}

let channelSeq = 0;

function client(cms: ReturnType<typeof fakeCms>, extra: Partial<AuthClientOptions> = {}) {
  return createAuthClient({
    url: BASE,
    siteId: SITE,
    fetcher: cms.fetcher,
    storage: memoryStorage(),
    crossTab: false,
    autoRefresh: false,
    ...extra,
  });
}

function recorder(auth: ReturnType<typeof createAuthClient>) {
  const events: AuthChangeEvent[] = [];
  auth.onAuthStateChange((e) => events.push(e));
  return events;
}

const flush = () => new Promise((r) => setTimeout(r, 20));

afterEach(() => {
  vi.useRealTimers();
});

describe("refresh: single-flight and rotation", () => {
  it("concurrent callers share ONE refresh when the token is expiring", async () => {
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock, refreshDelayMs: 10 });
    cms.addUser("a@example.test");
    const auth = client(cms, { now: () => clock });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    const before = auth.getState().session!;

    clock += 15 * 60_000 - 30_000; // 30 s left, inside the 60 s margin
    const sessions = await Promise.all(Array.from({ length: 10 }, () => auth.getSession()));
    expect(cms.stats.refreshes).toBe(1);
    expect(cms.stats.reuseDetected).toBe(0);
    expect(new Set(sessions.map((s) => s!.refreshToken)).size).toBe(1);
    expect(sessions[0]!.refreshToken).not.toBe(before.refreshToken);
    // The user survives a refresh (the refresh answer carries none).
    expect(sessions[0]!.user?.email).toBe("a@example.test");
  });

  it("a burst of 401s triggers one refresh and every call retries", async () => {
    const cms = fakeCms({ refreshDelayMs: 5 });
    cms.addUser("a@example.test");
    const auth = client(cms);
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    // Kill the access token server-side (bump the version) but keep the refresh family alive.
    const fam = [...cms.refresh.values()][0]!;
    const user = [...cms.users.values()][0]!;
    user.tokenVersion += 1;
    const results = await Promise.all(Array.from({ length: 5 }, () => auth.getUser()));
    expect(results.every((r) => r.email === "a@example.test")).toBe(true);
    expect(cms.stats.refreshes).toBe(1);
    expect(fam.revoked).toBe(true);
  });

  it("the auto-refresh timer refreshes when the device clock drives it (fires inside the margin)", async () => {
    // Before the fix the jitter was subtracted: the timer fired up to 5 s
    // before the margin, found nothing to refresh, and never re-armed.
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    const cms = fakeCms({ now: () => Date.now() });
    cms.addUser("a@example.test");
    const auth = client(cms, { autoRefresh: true, now: () => Date.now() });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(cms.stats.refreshes).toBeGreaterThanOrEqual(2);
    expect(cms.stats.reuseDetected).toBe(0);
    auth.close();
  });

  it("the auto-refresh timer re-arms when it fires before the due time by the client's clock", async () => {
    // Timers run on a monotonic clock, expiry on the wall clock: a clock step
    // back (NTP) or an early timer makes the refresh a no-op. The timer must
    // still be armed afterwards, or the session silently stops refreshing.
    vi.useFakeTimers({ now: 1_800_000_000_000 });
    let lag = 0;
    const cms = fakeCms({ now: () => Date.now() });
    cms.addUser("a@example.test");
    const auth = client(cms, { autoRefresh: true, now: () => Date.now() - lag });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    lag = 10_000;
    await vi.advanceTimersByTimeAsync(40 * 60_000);
    expect(cms.stats.refreshes).toBeGreaterThanOrEqual(2);
    expect(cms.stats.reuseDetected).toBe(0);
    auth.close();
  });

  it("a refused refresh signs out; a server error keeps the session", async () => {
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock });
    cms.addUser("a@example.test");
    const auth = client(cms, { now: () => clock });
    const events = recorder(auth);
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    clock += 15 * 60_000;

    cms.overrides.set("/api/v1/auth/refresh", { status: 503, body: { errors: [{ code: "UNAVAILABLE", message: "down" }] } });
    await expect(auth.refreshSession()).rejects.toMatchObject({ code: "UNAVAILABLE", status: 503 });
    expect(auth.getState().status).toBe("signed_in");

    for (const row of cms.refresh.values()) row.revoked = true; // revoked elsewhere (admin, password reset)
    cms.stats.reuseDetected = 0;
    await expect(auth.getSession()).resolves.toBeNull();
    expect(auth.getState().status).toBe("signed_out");
    expect(events).toContain("SIGNED_OUT");
  });

  it("does not call the server once the refresh token itself has expired", async () => {
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock });
    cms.addUser("a@example.test");
    const auth = client(cms, { now: () => clock });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    clock += 31 * 86_400_000;
    await expect(auth.getSession()).resolves.toBeNull();
    expect(cms.stats.refreshes).toBe(0);
  });

  it("sign-out during an in-flight refresh revokes the pair that refresh produced", async () => {
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock, refreshDelayMs: 30 });
    cms.addUser("a@example.test");
    const auth = client(cms, { now: () => clock });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    clock += 15 * 60_000;
    const pending = auth.refreshSession();
    await auth.signOut();
    await pending.catch(() => null);
    await flush();
    expect(auth.getState().status).toBe("signed_out");
    expect(cms.liveRefreshTokens()).toEqual([]);
    expect(cms.stats.reuseDetected).toBe(0);
  });

  it("signing in as someone else during an in-flight refresh keeps the new user", async () => {
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock, refreshDelayMs: 30 });
    cms.addUser("a@example.test");
    cms.addUser("b@example.test");
    const auth = client(cms, { now: () => clock });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    clock += 15 * 60_000;
    const pending = auth.refreshSession();
    await auth.signIn.password({ email: "b@example.test", password: "Secret-pass-1" });
    await pending;
    await flush();
    expect(auth.getState().session!.user?.email).toBe("b@example.test");
    // A's refreshed pair was revoked instead of left alive.
    const aId = cms.users.get("a@example.test")!.id;
    expect([...cms.refresh.values()].filter((r) => r.userId === aId && !r.revoked)).toEqual([]);
  });
});

describe("clock skew", () => {
  it("a client clock 10 minutes behind still refreshes before expiry", async () => {
    let server = 1_800_000_000_000;
    const skew = -10 * 60_000;
    const cms = fakeCms({ now: () => server });
    cms.addUser("a@example.test");
    const auth = client(cms, { now: () => server + skew });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    server += 14.5 * 60_000; // 30 s left on the server's clock; the device thinks 10.5 min
    await auth.getSession();
    expect(cms.stats.refreshes).toBe(1);
  });

  it("a client clock 10 minutes ahead does not treat a fresh token as expired", async () => {
    const server = 1_800_000_000_000;
    const cms = fakeCms({ now: () => server });
    cms.addUser("a@example.test");
    const auth = client(cms, { now: () => server + 10 * 60_000 });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    await auth.getSession();
    await auth.getSession();
    expect(cms.stats.refreshes).toBe(0);
  });
});

describe("auto refresh timer", () => {
  it("refreshes ahead of expiry without a caller", async () => {
    vi.useFakeTimers();
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock });
    cms.addUser("a@example.test");
    const auth = client(cms, { now: () => clock, autoRefresh: true });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    clock += 14 * 60_000 + 30_000;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(cms.stats.refreshes).toBeGreaterThanOrEqual(1);
    expect(cms.stats.reuseDetected).toBe(0);
    auth.close();
  });

  it("backs off after a failed refresh instead of retrying in a tight loop", async () => {
    vi.useFakeTimers();
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock });
    cms.addUser("a@example.test");
    let down = false;
    let attempts = 0;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      if (down && url.pathname === "/api/v1/auth/refresh") {
        attempts += 1;
        return new Response(JSON.stringify({ errors: [{ code: "UNAVAILABLE", message: "down" }] }), { status: 503 });
      }
      return cms.fetcher(input, init);
    }) as typeof fetch;
    const auth = client(cms, { now: () => clock, autoRefresh: true, fetcher });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    down = true;
    // Inside the refresh margin, with the CMS answering 503 (or the device offline).
    clock += 14 * 60_000 + 30_000;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    expect(attempts).toBeGreaterThanOrEqual(1);
    expect(attempts).toBeLessThanOrEqual(20);
    // The session is kept, and the timer recovers once the CMS answers again.
    expect(auth.getState().status).toBe("signed_in");
    down = false;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(cms.stats.refreshes).toBe(1);
    auth.close();
  });
});

describe("cross-tab", () => {
  function twoTabs(extra: Partial<AuthClientOptions> = {}) {
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock, refreshDelayMs: 15 });
    cms.addUser("a@example.test");
    const storage = sharedStorage();
    const storageKey = `lumibase.auth.test-${++channelSeq}`;
    const make = () => client(cms, { storage, storageKey, crossTab: true, now: () => clock, ...extra });
    return { cms, storage, make, a: make(), b: make(), tick: (ms: number) => (clock += ms) };
  }

  it("sign-in, refresh and sign-out in one tab reach the other (BroadcastChannel)", async () => {
    const { a, b, tick, cms } = twoTabs();
    const seen = recorder(b);
    await Promise.all([a.ready, b.ready]);
    await a.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    await flush();
    expect(b.getState().session?.refreshToken).toBe(a.getState().session?.refreshToken);

    tick(15 * 60_000);
    await a.refreshSession();
    await flush();
    expect(b.getState().session?.refreshToken).toBe(a.getState().session?.refreshToken);

    await a.signOut();
    await flush();
    expect(b.getState().status).toBe("signed_out");
    expect(seen).toEqual(["INITIAL_SESSION", "SIGNED_IN", "TOKEN_REFRESHED", "SIGNED_OUT"]);
    expect(cms.stats.reuseDetected).toBe(0);
    a.close();
    b.close();
  });

  it("both tabs refreshing at once use the refresh token ONCE", async () => {
    const { a, b, tick, cms } = twoTabs();
    await Promise.all([a.ready, b.ready]);
    await a.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    await flush();
    tick(15 * 60_000);
    const [sa, sb] = await Promise.all([a.getSession(), b.getSession()]);
    expect(cms.stats.refreshes).toBe(1);
    expect(cms.stats.reuseDetected).toBe(0);
    expect(sa!.refreshToken).toBe(sb!.refreshToken);
    expect(cms.liveRefreshTokens()).toEqual([sa!.refreshToken]);
    a.close();
    b.close();
  });

  it("a tab that missed the broadcast adopts the rotated session from storage instead of reusing its token", async () => {
    // No messages at all: only the shared storage and the lock connect the tabs.
    const { cms, make, tick } = twoTabs({ crossTab: false });
    const a = make();
    await a.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    const b = make(); // loads A's session from storage
    await b.ready;
    const stale = b.getState().session!.refreshToken;
    tick(15 * 60_000);
    await a.refreshSession();
    expect(b.getState().session!.refreshToken).toBe(stale); // b never heard of it
    const s = await b.getSession();
    expect(cms.stats.refreshes).toBe(1);
    expect(cms.stats.reuseDetected).toBe(0);
    expect(s!.refreshToken).toBe(a.getState().session!.refreshToken);
  });

  it("sign-out revokes the refresh token another tab rotated to, not this tab's stale one", async () => {
    // No messages: B never hears of A's rotation, only the shared storage tells.
    const logouts: string[] = [];
    let clock = 1_800_000_000_000;
    const cms = fakeCms({ now: () => clock });
    cms.addUser("a@example.test");
    const spy = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/v1/auth/logout")) logouts.push(JSON.parse(String(init?.body)).refreshToken);
      return cms.fetcher(input, init);
    }) as typeof fetch;
    const storage = sharedStorage();
    const storageKey = `lumibase.auth.test-${++channelSeq}`;
    const make = () => client(cms, { storage, storageKey, crossTab: false, now: () => clock, fetcher: spy });
    const a = make();
    await a.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    const b = make();
    await b.ready;
    const stale = b.getState().session!.refreshToken;
    clock += 15 * 60_000;
    await a.refreshSession();
    const rotated = a.getState().session!.refreshToken;
    expect(rotated).not.toBe(stale);
    expect(b.getState().session!.refreshToken).toBe(stale);

    await b.signOut();
    expect(logouts).toEqual([rotated]);
    expect(b.getState().status).toBe("signed_out");
    expect(storage.data.size).toBe(0);
  });

  it("a hung revocation cannot keep the session: the local session is dropped first", async () => {
    vi.useFakeTimers();
    const cms = fakeCms();
    cms.addUser("a@example.test");
    const hung = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("/api/v1/auth/logout")) {
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return cms.fetcher(input, init);
    }) as typeof fetch;
    const storage = sharedStorage();
    const auth = client(cms, { storage, fetcher: hung });
    await auth.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
    const out = auth.signOut();
    await vi.advanceTimersByTimeAsync(0);
    expect(auth.getState().status).toBe("signed_out"); // dropped while revocation hangs
    expect(storage.data.size).toBe(0);
    await vi.advanceTimersByTimeAsync(5_000);
    await expect(out).resolves.toBeUndefined();
  });

  it("falls back to storage events without BroadcastChannel", async () => {
    const listeners: Array<(e: { key: string | null; newValue: string | null }) => void> = [];
    const g = globalThis as Record<string, unknown>;
    const saved = { window: g.window, add: g.addEventListener, remove: g.removeEventListener };
    g.window = globalThis;
    g.addEventListener = (type: string, fn: (e: { key: string | null; newValue: string | null }) => void) => {
      if (type === "storage") listeners.push(fn);
    };
    g.removeEventListener = () => {};
    try {
      let clock = 1_800_000_000_000;
      const cms = fakeCms({ now: () => clock });
      cms.addUser("a@example.test");
      const inner = memoryStorage();
      const key = `lumibase.auth.fallback-${++channelSeq}`;
      // A localStorage that fires `storage` events like a browser does.
      const storage: AuthStorage = {
        shared: true,
        getItem: (k) => inner.getItem(k),
        setItem: (k, v) => {
          inner.setItem(k, v);
          for (const fn of listeners) fn({ key: k, newValue: v });
        },
        removeItem: (k) => {
          inner.removeItem(k);
          for (const fn of listeners) fn({ key: k, newValue: null });
        },
      };
      const opts = { storage, storageKey: key, crossTab: true, broadcastChannel: false as const, now: () => clock };
      const a = client(cms, opts);
      const b = client(cms, opts);
      const seen = recorder(b);
      await Promise.all([a.ready, b.ready]);
      await a.signIn.password({ email: "a@example.test", password: "Secret-pass-1" });
      expect(b.getState().session?.refreshToken).toBe(a.getState().session?.refreshToken);
      clock += 15 * 60_000;
      await a.refreshSession();
      expect(b.getState().session?.refreshToken).toBe(a.getState().session?.refreshToken);
      await a.signOut();
      expect(b.getState().status).toBe("signed_out");
      expect(seen).toEqual(["INITIAL_SESSION", "SIGNED_IN", "TOKEN_REFRESHED", "SIGNED_OUT"]);
      a.close();
      b.close();
    } finally {
      g.window = saved.window;
      g.addEventListener = saved.add;
      g.removeEventListener = saved.remove;
    }
  });
});
