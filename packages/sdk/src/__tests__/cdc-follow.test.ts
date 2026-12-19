import { describe, expect, it } from "vitest";

import { createLumiClient, LumiError } from "../client";
import { createSseParser, followCdcEvents, type CdcFollowParams } from "../rest";
import type { CdcEventEnvelope } from "../types";

/**
 * `followCdcEvents` — Change Feed over SSE with a transparent fall-back to
 * long-polling. The transport is a scripted fetcher; no server.
 */

function envelope(n: number): CdcEventEnvelope {
  return {
    id: `evt${n}`,
    type: "items.update",
    schemaVersion: 1,
    siteId: "site_1",
    collection: "posts",
    itemId: `item${n}`,
    operation: "update",
    occurredAt: new Date(1_800_000_000_000 + n).toISOString(),
    actor: { type: "user", id: "u1" },
    source: "api",
    cursor: `C${n}`,
  };
}

const change = (n: number) => `id: C${n}\nevent: change\ndata: ${JSON.stringify(envelope(n))}\n\n`;

function sse(chunks: string[], opts: { failAfter?: boolean } = {}): Response {
  const encoder = new TextEncoder();
  const queue = [...chunks];
  const body = new ReadableStream<Uint8Array>({
    // One chunk per read, so an error after the chunks does not discard them.
    pull(controller) {
      const chunk = queue.shift();
      if (chunk !== undefined) controller.enqueue(encoder.encode(chunk));
      else if (opts.failAfter) controller.error(new Error("socket hang up"));
      else controller.close();
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

type Step = (url: URL, init: RequestInit | undefined) => Response | Promise<Response>;

function harness(steps: Step[]) {
  const calls: URL[] = [];
  const controller = new AbortController();
  const fetcher = async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push(url);
    const step = steps.shift();
    if (!step) {
      // Script exhausted: stop the generator.
      controller.abort();
      throw new DOMException("aborted", "AbortError");
    }
    return step(url, init);
  };
  const client = createLumiClient({
    url: "https://api.example.test",
    token: "t",
    siteId: "site_1",
    fetcher: fetcher as unknown as typeof fetch,
  });
  const cursors: string[] = [];
  const transports: Array<[string, string | undefined]> = [];
  const run = async (params: CdcFollowParams = {}) => {
    const seen: string[] = [];
    for await (const event of followCdcEvents({
      signal: controller.signal,
      sleep: async () => undefined,
      onCursor: (c) => cursors.push(c),
      onTransport: (t, reason) => transports.push([t, reason]),
      ...params,
    })(client)) {
      seen.push(event.id);
    }
    return seen;
  };
  return { calls, cursors, transports, run };
}

describe("createSseParser", () => {
  it("reassembles frames split across chunks and ignores comments and retry", () => {
    const parse = createSseParser();
    expect(parse("retry: 2000\n\n: keep-alive\n\nid: C1\neve")).toEqual([]);
    expect(parse("nt: change\ndata: {\"a\":")).toEqual([]);
    expect(parse("1}\n\nevent: end\r\ndata: {}\r\n\r\n")).toEqual([
      { id: "C1", event: "change", data: '{"a":1}' },
      { id: undefined, event: "end", data: "{}" },
    ]);
  });
});

describe("followCdcEvents", () => {
  it("streams events, reports each cursor, and reconnects after a planned end from the last cursor", async () => {
    const h = harness([
      () => sse(["retry: 2000\n\n", change(1), change(2), 'event: end\ndata: {"reason":"max_duration"}\n\n']),
      () => sse([change(3)]),
    ]);
    expect(await h.run({ collections: ["posts"], from: "now" })).toEqual(["evt1", "evt2", "evt3"]);
    expect(h.cursors).toEqual(["C1", "C2", "C3"]);
    expect(h.transports).toEqual([["stream", undefined]]);
    expect(h.calls[0]!.pathname).toBe("/api/v1/cdc/stream");
    expect(h.calls[0]!.searchParams.get("collections")).toBe("posts");
    expect(h.calls[0]!.searchParams.get("from")).toBe("now");
    expect(h.calls[0]!.searchParams.get("cursor")).toBeNull();
    // Reconnect resumes after C2 and no longer says where to start.
    expect(h.calls[1]!.searchParams.get("cursor")).toBe("C2");
    expect(h.calls[1]!.searchParams.get("from")).toBeNull();
  });

  it("resumes from the last delivered cursor when the connection drops mid-stream", async () => {
    const h = harness([() => sse([change(1)], { failAfter: true }), () => sse([change(2)])]);
    expect(await h.run()).toEqual(["evt1", "evt2"]);
    expect(h.calls[1]!.searchParams.get("cursor")).toBe("C1");
    expect(h.transports).toEqual([["stream", undefined]]);
  });

  it("falls back to long-polling when the server has no stream endpoint, keeping the cursor", async () => {
    const h = harness([
      () => json({ errors: [{ code: "NOT_FOUND", message: "nope" }] }, 404),
      () => json({ data: [envelope(5), envelope(6)], meta: { nextCursor: "C6", hasMore: false } }),
      () => json({ data: [envelope(7)], meta: { nextCursor: "C7", hasMore: false } }),
    ]);
    expect(await h.run({ cursor: "C4", operations: ["update"] })).toEqual(["evt5", "evt6", "evt7"]);
    expect(h.transports).toEqual([["poll", "stream endpoint answered 404"]]);
    expect(h.calls[1]!.pathname).toBe("/api/v1/cdc/events");
    expect(h.calls[1]!.searchParams.get("cursor")).toBe("C4");
    expect(h.calls[1]!.searchParams.get("wait")).toBe("25");
    expect(h.calls[1]!.searchParams.get("operations")).toBe("update");
    expect(h.calls[2]!.searchParams.get("cursor")).toBe("C6");
    // While polling the resume point moves once per page.
    expect(h.cursors).toEqual(["C6", "C7"]);
  });

  it("falls back when a proxy answers the stream with something that is not an event stream", async () => {
    const h = harness([
      () => new Response("<html>gateway</html>", { status: 200, headers: { "content-type": "text/html" } }),
      () => json({ data: [envelope(1)], meta: { nextCursor: "C1", hasMore: false } }),
    ]);
    expect(await h.run()).toEqual(["evt1"]);
    expect(h.transports[0]![0]).toBe("poll");
  });

  it("falls back after the stream connection fails twice, and after a stream that already delivered keeps its cursor", async () => {
    const h = harness([
      () => sse([change(1)]),
      () => Promise.reject(new TypeError("fetch failed")),
      () => Promise.reject(new TypeError("fetch failed")),
      () => json({ data: [envelope(2)], meta: { nextCursor: "C2", hasMore: false } }),
    ]);
    expect(await h.run()).toEqual(["evt1", "evt2"]);
    expect(h.transports).toEqual([
      ["stream", undefined],
      ["poll", "stream connection failed twice"],
    ]);
    expect(h.calls[3]!.pathname).toBe("/api/v1/cdc/events");
    expect(h.calls[3]!.searchParams.get("cursor")).toBe("C1");
  });

  it("transport: 'poll' never opens a stream", async () => {
    const h = harness([() => json({ data: [envelope(1)], meta: { nextCursor: "C1", hasMore: false } })]);
    expect(await h.run({ transport: "poll", pollWait: 10 })).toEqual(["evt1"]);
    expect(h.calls.every((u) => u.pathname === "/api/v1/cdc/events")).toBe(true);
    expect(h.calls[0]!.searchParams.get("wait")).toBe("10");
  });

  it("does not fall back on an authorization error: it throws", async () => {
    const h = harness([() => json({ errors: [{ code: "FORBIDDEN", message: "Requires the cdc:subscribe capability." }] }, 403)]);
    await expect(h.run()).rejects.toMatchObject({ status: 403 });
    expect(h.calls).toHaveLength(1);
  });

  it("throws 410 with the earliest cursor when the feed reports the cursor expired, before or during the stream", async () => {
    const before = harness([
      () => json({ errors: [{ code: "CURSOR_EXPIRED", message: "expired", earliestCursor: "C9" }] }, 410),
    ]);
    await expect(before.run({ cursor: "old" })).rejects.toMatchObject({ status: 410 });

    const during = harness([
      () => sse([change(1), 'event: error\ndata: {"code":"CURSOR_EXPIRED","earliestCursor":"C9"}\n\n']),
    ]);
    const err = await during.run().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LumiError);
    expect((err as LumiError).status).toBe(410);
    expect((err as LumiError).body.errors[0].earliestCursor).toBe("C9");
  });
});
