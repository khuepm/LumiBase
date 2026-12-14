import { describe, expect, it } from "vitest";

import { createLumiClient, LumiError } from "../../client";
import {
  checkpointCoEdit,
  coEditErrorCode,
  getCoEditState,
  postCoEditUpdate,
  resetCoEdit,
  type CoEditState,
} from "../coedit";

const DOC = "posts/abc/~/body/~";

function recording(response: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = createLumiClient({
    url: "https://api.example.test/",
    token: "dev:user",
    siteId: "site_1",
    fetcher: (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return response(url, init);
    }) as unknown as typeof fetch,
  });
  return { client, calls };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("co-editing commands (#854)", () => {
  it("getCoEditState sends the doc key and the state vector, and returns the state", async () => {
    const state: CoEditState = {
      doc: DOC, generation: 3, canEdit: true, pending: { updates: 0, bytes: 0, overdue: false },
      checkpointError: null, update: "AAA=", stateVector: "AA==", grant: "g", grantExpiresAt: "2026-12-08T00:00:00.000Z",
    };
    const { client, calls } = recording(() => json({ data: state }));
    expect(await client.request(getCoEditState(DOC, { stateVector: "AQI=" }))).toEqual(state);
    const url = new URL(calls[0]!.url);
    expect(url.pathname).toBe("/api/v1/coedit/state");
    expect(url.searchParams.get("doc")).toBe(DOC);
    expect(url.searchParams.get("sv")).toBe("AQI=");
    expect(new Headers(calls[0]!.init.headers).get("x-lumi-site")).toBe("site_1");
  });

  it("postCoEditUpdate posts the update with the realtime session header", async () => {
    const { client, calls } = recording(() =>
      json({ data: { status: "accepted", duplicate: false, generation: 3, checkpointed: false, itemBehind: true } }),
    );
    const out = await client.request(postCoEditUpdate({ doc: DOC, generation: 3, updateId: "u1", update: "AAA=" }, { sessionId: "s9" }));
    expect(out).toMatchObject({ status: "accepted", generation: 3, itemBehind: true });
    expect(calls[0]!.url).toBe("https://api.example.test/api/v1/coedit/updates");
    expect(calls[0]!.init.method).toBe("POST");
    expect(new Headers(calls[0]!.init.headers).get("x-lumi-realtime-session")).toBe("s9");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ doc: DOC, generation: 3, updateId: "u1", update: "AAA=" });
  });

  it("checkpointCoEdit and resetCoEdit post the doc key", async () => {
    const { client, calls } = recording((url) =>
      json({ data: url.endsWith("/checkpoint") ? { status: "idle", generation: 1 } : { status: "reset", generation: 2, discarded: 4 } }),
    );
    expect(await client.request(checkpointCoEdit(DOC))).toEqual({ status: "idle", generation: 1 });
    expect(await client.request(resetCoEdit(DOC))).toEqual({ status: "reset", generation: 2, discarded: 4 });
    expect(calls.map((c) => [c.url.replace("https://api.example.test", ""), JSON.parse(String(c.init.body))])).toEqual([
      ["/api/v1/coedit/checkpoint", { doc: DOC }],
      ["/api/v1/coedit/reset", { doc: DOC }],
    ]);
  });

  it("rejects with a LumiError whose code and Retry-After are typed", async () => {
    const { client } = recording(() =>
      json({ errors: [{ code: "RATE_LIMITED", message: "slow down" }] }, 429, { "retry-after": "7" }),
    );
    const err = await client.request(postCoEditUpdate({ doc: DOC, generation: 1, updateId: "u", update: "AA==" })).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LumiError);
    expect(coEditErrorCode(err)).toBe("RATE_LIMITED");
    expect((err as LumiError).retryAfter).toBe(7);
    expect(coEditErrorCode(new Error("network"))).toBeNull();
  });
});
