// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createLumiClient } from "@lumibase/sdk";

import { lumiForm } from "../form";

it("renders the form, keeps typed text on an unchanged update, and cleans up", async () => {
  const calls: string[] = [];
  const client = createLumiClient({
    url: "https://cms.test",
    token: "",
    siteId: "site_1",
    fetcher: (async (url: string) => {
      calls.push(String(url));
      return new Response(JSON.stringify({ data: { id: "f1", key: "contact", name: "Contact", fields: [{ name: "name", type: "string", interface: "input", label: "Name", note: null, required: true, options: {}, rules: [] }], consent: null, success: { message: null, redirectUrl: null }, challenge: null } }));
    }) as unknown as typeof fetch,
  });
  const node = document.createElement("div");
  const action = lumiForm(node, { client, formId: "contact" }) as { update: (p: { client: typeof client; formId: string }) => void; destroy: () => void };
  await vi.waitFor(() => expect(node.querySelector("form")).toBeTruthy());
  node.querySelector<HTMLInputElement>('[name="name"]')!.value = "Ada";
  action.update({ client, formId: "contact" });
  expect(node.querySelector<HTMLInputElement>('[name="name"]')!.value).toBe("Ada");
  action.update({ client, formId: "other" });
  await vi.waitFor(() => expect(calls).toHaveLength(2));
  expect(calls[1]).toContain("/forms/other/public");
  action.destroy();
  expect(node.childElementCount).toBe(0);
});
