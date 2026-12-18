// @vitest-environment jsdom
import { expect, it, vi } from "vitest";

import { defineLumiForm } from "../form";

it("renders when it enters the page, reports the answer, and cleans up when it leaves", async () => {
  const fetcher = vi.fn(async (url: string) =>
    new Response(JSON.stringify({ data: String(url).includes("/public") ? { id: "f1", key: "contact", name: "Contact", fields: [], consent: null, success: { message: "Thanks", redirectUrl: null }, challenge: null } : { id: "s1" } })),
  );
  defineLumiForm({ fetcher: fetcher as unknown as typeof fetch });
  defineLumiForm(); // A second script on the page is fine.
  document.body.innerHTML = '<lumi-form form-id="contact" cms="https://cms.test" site="site_1"></lumi-form>';
  const element = document.querySelector("lumi-form")!;
  const submitted = vi.fn();
  element.addEventListener("lumi:submitted", (e) => submitted((e as CustomEvent).detail));
  await vi.waitFor(() => expect(element.querySelector("form")).toBeTruthy());
  expect(String(fetcher.mock.calls[0]![0])).toBe("https://cms.test/api/v1/forms/contact/public?site=site_1");
  element.querySelector("form")!.dispatchEvent(new Event("submit", { cancelable: true }));
  await vi.waitFor(() => expect(submitted).toHaveBeenCalledWith({ id: "s1" }));
  element.remove();
  expect(element.childElementCount).toBe(0);
});
