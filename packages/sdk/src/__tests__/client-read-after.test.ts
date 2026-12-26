import { describe, expect, it, vi } from "vitest";
import { createLumiClient } from "../client";

/** A server that answers each request with the next `x-lumibase-read-after` value. */
function setup(answers: Array<string | null>) {
  const sent: Array<string | null> = [];
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    sent.push(new Headers(init?.headers).get("x-lumibase-read-after"));
    const value = answers.shift() ?? null;
    return new Response(JSON.stringify({ data: 1 }), { headers: value === null ? {} : { "x-lumibase-read-after": value } });
  });
  const client = createLumiClient({ url: "http://x", token: "t", siteId: "s", fetcher: fetcher as unknown as typeof fetch });
  return { client, sent };
}

describe("client read-after header", () => {
  it("is never sent to a server that does not use it", async () => {
    const { client, sent } = setup([null, null]);
    await client.rawRequest("/a");
    await client.rawRequest("/b");
    expect(sent).toEqual([null, null]);
  });

  it("sends back the largest value, so a later read does not shorten the window", async () => {
    const { client, sent } = setup(["0", "1700000000000", "0", "junk", null]);
    for (let i = 0; i < 5; i += 1) await client.rawRequest("/a");
    expect(sent).toEqual([null, "0", "1700000000000", "1700000000000", "1700000000000"]);
  });

  it("works for streamed responses as well", async () => {
    const { client, sent } = setup(["42", null]);
    await client.rawFetch("/a");
    await client.rawFetch("/b");
    expect(sent).toEqual([null, "42"]);
  });
});
