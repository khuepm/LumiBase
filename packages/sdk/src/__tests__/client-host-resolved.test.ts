import { afterEach, describe, expect, it, vi } from "vitest";

import { createClient, createLumiClient } from "../client";
import { RealtimeClient } from "../realtime";
import { AudienceClient, type WebSocketLike } from "../realtime/audience";
import { legacyRest } from "../rest/legacy";

/**
 * App connect: a client app connects with only a public config
 * (`{ url, apiKey }`). Without a site id the SDK sends no `X-Lumi-Site` and
 * the server resolves the site from the request host. Passing a site id keeps
 * the previous behaviour byte for byte.
 */

function okResponse(data: unknown = {}): Response {
  return new Response(JSON.stringify({ data }), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}

function recordingFetcher() {
  const calls: Array<{ url: string; headers: Headers }> = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), headers: new Headers(init?.headers) });
    return okResponse();
  }) as typeof fetch;
  return { calls, fetcher };
}

describe("createClient without a siteId", () => {
  it("sends no X-Lumi-Site and uses the publishable key as the bearer", async () => {
    const { calls, fetcher } = recordingFetcher();
    const lumi = createClient({ url: "https://api.acme.test", apiKey: "lbk_pub_abc", fetcher });

    await lumi.rawRequest("/api/v1/items/articles");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.has("x-lumi-site")).toBe(false);
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer lbk_pub_abc");
    expect(lumi.siteId).toBeUndefined();
  });

  it("rawFetch also omits X-Lumi-Site", async () => {
    const { calls, fetcher } = recordingFetcher();
    const lumi = createClient({ url: "https://api.acme.test", apiKey: "lbk_pub_abc", fetcher });

    await lumi.rawFetch("/api/v1/items/articles/export");

    expect(calls[0]?.headers.has("x-lumi-site")).toBe(false);
  });

  it("sends no Authorization at all when neither token nor apiKey is set", async () => {
    const { calls, fetcher } = recordingFetcher();
    const lumi = createClient({ url: "https://api.acme.test", fetcher });

    await lumi.rawRequest("/api/v1/items/articles");

    expect(calls[0]?.headers.has("authorization")).toBe(false);
    expect(lumi.token).toBe("");
  });

  it("prefers the signed-in user's token over the publishable key", async () => {
    const { calls, fetcher } = recordingFetcher();
    const lumi = createClient({
      url: "https://api.acme.test",
      apiKey: "lbk_pub_abc",
      token: "user-session",
      fetcher,
    });

    await lumi.rawRequest("/api/v1/items/articles");

    expect(calls[0]?.headers.get("authorization")).toBe("Bearer user-session");
  });

  it("omits X-Lumi-Site on the silent refresh call too", async () => {
    const calls: Array<{ url: string; headers: Headers }> = [];
    let first = true;
    const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, headers: new Headers(init?.headers) });
      if (url.endsWith("/api/v1/auth/refresh")) {
        return okResponse({ token: "fresh", refreshToken: "r2" });
      }
      if (first) {
        first = false;
        return new Response(JSON.stringify({ errors: [{ code: "UNAUTHENTICATED", message: "x" }] }), {
          status: 401,
        });
      }
      return okResponse();
    }) as typeof fetch;

    const lumi = createClient({
      url: "https://api.acme.test",
      token: "stale",
      refreshToken: "r1",
      fetcher,
    });
    await lumi.rawRequest("/api/v1/items/articles");

    const refresh = calls.find((c) => c.url.endsWith("/api/v1/auth/refresh"));
    expect(refresh).toBeDefined();
    expect(refresh?.headers.has("x-lumi-site")).toBe(false);
    expect(calls.at(-1)?.headers.get("authorization")).toBe("Bearer fresh");
  });
});

describe("createLumiClient with a siteId (backward compatible)", () => {
  it("still sends X-Lumi-Site and the token", async () => {
    const { calls, fetcher } = recordingFetcher();
    const client = createLumiClient({
      url: "https://api.example.test",
      token: "t",
      siteId: "site_1",
      fetcher,
    });

    await client.rawRequest("/api/v1/items/articles");

    expect(calls[0]?.headers.get("x-lumi-site")).toBe("site_1");
    expect(calls[0]?.headers.get("authorization")).toBe("Bearer t");
    expect(client.siteId).toBe("site_1");
  });

  it("createClient is the same function as createLumiClient", () => {
    expect(createClient).toBe(createLumiClient);
  });
});

describe("realtime without a siteId", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("RealtimeClient omits X-Lumi-Site on the ticket and ?site= on the socket URL", async () => {
    const fetchMock = vi.fn(async () => okResponse({ ticket: "tkt" }));
    const sockets: string[] = [];
    class FakeWS {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      constructor(public url: string) {
        sockets.push(url);
      }
      addEventListener(): void {}
      close(): void {}
      send(): void {}
    }
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("WebSocket", FakeWS);

    const rt = new RealtimeClient({ baseUrl: "https://api.acme.test", token: "user" });
    rt.connect();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    rt.disconnect();

    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect(new Headers(init.headers).has("x-lumi-site")).toBe(false);
    const url = new URL(sockets[0] ?? "");
    expect(url.searchParams.get("ticket")).toBe("tkt");
    expect(url.searchParams.has("site")).toBe(false);
    expect(url.searchParams.has("siteId")).toBe(false);
  });

  it("RealtimeClient keeps ?site= when a siteId is given", async () => {
    const sockets: string[] = [];
    class FakeWS {
      static OPEN = 1;
      static CONNECTING = 0;
      readyState = 0;
      constructor(public url: string) {
        sockets.push(url);
      }
      addEventListener(): void {}
      close(): void {}
      send(): void {}
    }
    vi.stubGlobal("fetch", vi.fn(async () => okResponse({ ticket: "tkt" })));
    vi.stubGlobal("WebSocket", FakeWS);

    const rt = new RealtimeClient({ baseUrl: "https://api.acme.test", token: "user", siteId: "site_1" });
    rt.connect();
    await vi.waitFor(() => expect(sockets).toHaveLength(1));
    rt.disconnect();

    expect(new URL(sockets[0] ?? "").searchParams.get("site")).toBe("site_1");
  });

  it("AudienceClient omits X-Lumi-Site on the audience ticket", async () => {
    const fetchImpl = vi.fn(async () => okResponse({ ticket: "tkt" })) as unknown as typeof fetch;
    const opened: string[] = [];
    const client = new AudienceClient({
      baseUrl: "https://api.acme.test",
      token: "user",
      fetchImpl,
      webSocketFactory: (url): WebSocketLike => {
        opened.push(url);
        return {
          readyState: 0,
          send: () => undefined,
          close: () => undefined,
          addEventListener: () => undefined,
        };
      },
    });
    client.connect();
    await vi.waitFor(() => expect(opened).toHaveLength(1));
    client.disconnect();

    const calls = (fetchImpl as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls;
    expect(new Headers(calls[0]?.[1].headers).has("x-lumi-site")).toBe(false);
  });

  it("legacy realtime.create passes an undefined siteId through", () => {
    const lumi = createClient({ url: "https://api.acme.test", apiKey: "lbk_pub_abc" }).with(legacyRest());
    const rt = lumi.realtime.create("user");
    expect((rt as unknown as { opts: { siteId?: string } }).opts.siteId).toBeUndefined();
  });
});
