import { describe, expect, it, vi } from "vitest";

import { createLumiClient } from "../client";
import { legacyRest } from "../rest/legacy";

/**
 * `tm.lookup` / `tm.lookupWithMeta` against the route's real answer shape
 * (security hardening round 2): `{ data: { match: { entry, score } | null },
 * meta: { threshold, limited } }`. `lookup` used to read `match.targetText`,
 * which the route never sends, and dropped `meta`, so a lookup cut short by
 * the server's work bound looked like a plain "no match".
 */
function client(body: unknown) {
  const fetcher = vi.fn(async () => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }));
  return createLumiClient({ url: "https://api.example.test/", token: "tok", siteId: "site_1", fetcher: fetcher as unknown as typeof fetch }).with(legacyRest());
}

const hit = {
  data: { match: { entry: { id: "tm_1", sourceText: "Hello", targetText: "Xin chào", quality: 100, source: "imported" }, score: 92 } },
  meta: { threshold: 75, limited: false },
};

describe("tm lookup", () => {
  it("normalizes the route's match", async () => {
    expect(await client(hit).tm.lookup({ query: "Hello!", sourceLang: "en", targetLang: "vi" })).toEqual({
      targetText: "Xin chào", similarity: 92, source: "imported", entryId: "tm_1",
    });
  });

  it("lookupWithMeta keeps `limited` and the applied threshold, also without a match", async () => {
    const res = await client({ data: { match: null }, meta: { threshold: 75, limited: true } }).tm.lookupWithMeta({ query: "x", sourceLang: "en", targetLang: "vi" });
    expect(res).toEqual({ match: null, limited: true, threshold: 75 });
    expect((await client(hit).tm.lookupWithMeta({ query: "Hello!", sourceLang: "en", targetLang: "vi" })).match?.targetText).toBe("Xin chào");
  });
});
