import { describe, expect, it, vi } from "vitest";

import { createLumiClient } from "../client";
import { legacyRest } from "../rest/legacy";

/** SDK coverage for `client.languages` (site language registry, #1164). */

function setup() {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const fetcher = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      method: init?.method ?? "GET",
      path: url.pathname + url.search,
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    return new Response(JSON.stringify({ data: { version: 1, defaultLanguage: "en", languages: [], supported: [] } }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  const client = createLumiClient({
    url: "https://api.example.test/",
    token: "tok",
    siteId: "site_1",
    fetcher: fetcher as unknown as typeof fetch,
  }).with(legacyRest());
  return { client, calls };
}

describe("client.languages", () => {
  it("maps every operation to its route", async () => {
    const { client, calls } = setup();
    await client.languages.get();
    await client.languages.catalog();
    await client.languages.add({ code: "pt-BR", fallback: ["pt"] });
    await client.languages.update("pt-BR", { enabled: false });
    await client.languages.reorder(["pt-BR", "en"]);
    await client.languages.setDefault("pt-BR");
    await client.languages.completeness();
    await client.languages.usage("zh-Hant");
    await client.languages.remove("vi");
    await client.languages.remove("vi", { confirm: true });
    expect(calls).toEqual([
      { method: "GET", path: "/api/v1/languages", body: undefined },
      { method: "GET", path: "/api/v1/languages/catalog", body: undefined },
      { method: "POST", path: "/api/v1/languages", body: { code: "pt-BR", fallback: ["pt"] } },
      { method: "PATCH", path: "/api/v1/languages/pt-BR", body: { enabled: false } },
      { method: "PUT", path: "/api/v1/languages/order", body: { codes: ["pt-BR", "en"] } },
      { method: "PUT", path: "/api/v1/languages/default", body: { code: "pt-BR" } },
      { method: "GET", path: "/api/v1/languages/completeness", body: undefined },
      { method: "GET", path: "/api/v1/languages/zh-Hant/usage", body: undefined },
      { method: "DELETE", path: "/api/v1/languages/vi", body: undefined },
      { method: "DELETE", path: "/api/v1/languages/vi?confirm=true", body: undefined },
    ]);
  });
});
