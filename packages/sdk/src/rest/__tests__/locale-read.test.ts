import { describe, expect, expectTypeOf, it } from "vitest";

import { createLumiClient } from "../../client";
import type { ItemRow, SchemaOf } from "../../types";
import { readItem, readItems } from "../index";
import { legacyRest } from "../legacy";

/** `locale` / `fallback` on item reads (#1164 LM6). */

interface Posts {
  title?: Partial<Record<string, string>> | null;
}
type PostsLocalized = Omit<Posts, "title"> & { title?: string | null };
type Schema = SchemaOf<{ posts: Posts }>;

function setup(body: unknown = { data: [], meta: { total: 0, limit: 25, offset: 0 } }) {
  const calls: string[] = [];
  const client = createLumiClient<Schema>({
    url: "https://api.example.test",
    token: "t",
    siteId: "site_1",
    fetcher: (async (input: RequestInfo | URL) => {
      calls.push(decodeURIComponent(String(input)));
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch,
  });
  // `with` extends the client in place, so the composable test asks for a plain one.
  return { calls, client, rest: () => client.with(legacyRest()) };
}

describe("locale on item reads", () => {
  it("list sends locale and the fallback choice", async () => {
    const { calls, rest: withRest } = setup();
    const rest = withRest();
    await rest.items("posts").list({ locale: "vi" });
    await rest.items("posts").list({ locale: "vi", fallback: false });
    await rest.items("posts").list({ locale: "vi", fallback: ["fr", "en"], sort: ["title"] });
    await rest.items("posts").list({ fallback: false });
    expect(calls[0]).toMatch(/\/items\/posts\?locale=vi$/);
    expect(calls[1]).toMatch(/locale=vi&fallback=false$/);
    expect(calls[2]).toMatch(/sort=title&locale=vi&fallback=fr,en$/);
    // `fallback` alone means nothing and is not sent.
    expect(calls[3]).toMatch(/\/items\/posts$/);
  });

  it("detail sends them next to fields and returns meta.locale", async () => {
    const meta = { locale: { locale: "vi", fallback: ["en"], fallbacks: { p1: { title: "en" } } } };
    const { calls, rest: withRest } = setup({ data: { id: "p1", data: { title: "Hello" } }, meta });
    const rest = withRest();
    const res = await rest.items("posts").detail<PostsLocalized>("p1", ["title"], { locale: "vi" });
    expect(calls[0]).toMatch(/\/items\/posts\/p1\?fields=title&locale=vi$/);
    expect(res.meta).toEqual(meta);
    expectTypeOf(res.data).toEqualTypeOf<ItemRow<PostsLocalized>>();
    expectTypeOf(res.data.data.title).toEqualTypeOf<string | null | undefined>();
  });

  it("the composable commands send them too", async () => {
    const { calls, client } = setup();
    await client.request(readItems("posts", { locale: "fr", fallback: false }));
    await client.request(readItem("posts", "p1", undefined, { locale: "fr" }));
    expect(calls[0]).toMatch(/\/items\/posts\?locale=fr&fallback=false$/);
    expect(calls[1]).toMatch(/\/items\/posts\/p1\?locale=fr$/);
  });
});
