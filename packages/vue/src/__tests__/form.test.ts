// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createApp, h, nextTick, ref, type App } from "vue";
import { createLumiClient, mountForm } from "@lumibase/sdk";

import { LumiForm } from "../form";

/** `<LumiForm>` over the SDK's `mountForm` (#925): rendering, sending, errors, human check. */

const FORM = {
  id: "f1",
  key: "contact",
  name: "Contact us",
  fields: [
    { name: "name", type: "string", interface: "input", label: "<b>Name</b>", note: null, required: true, options: {}, rules: [] },
    { name: "email", type: "string", interface: "input", label: "Email", note: "We reply here", required: true, options: {}, rules: [{ rule: "email" }] },
    { name: "age", type: "integer", interface: "input", label: "Age", note: null, required: false, options: {}, rules: [{ rule: "min", options: 18 }] },
    { name: "topic", type: "string", interface: "select-dropdown", label: "Topic", note: null, required: false, options: { choices: [] }, rules: [] },
    { name: "tags", type: "json", interface: "select-multiple-checkbox", label: "Tags", note: null, required: false, options: { choices: [{ value: "a", text: "A" }, { value: "b", text: "B" }] }, rules: [] },
  ],
  consent: { version: 3, text: "I agree", url: "javascript:alert(1)", required: true },
  success: { message: "Thanks <i>you</i>", redirectUrl: null as string | null },
  challenge: null as null | { provider: "turnstile"; siteKey: string },
};

let app: App | undefined;
let host: HTMLElement;
let sent: Array<Record<string, unknown>>;
let answers: Array<() => Response>;
let form: typeof FORM;

const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });
const client = () =>
  createLumiClient({
    url: "https://cms.test",
    token: "",
    siteId: "site_1",
    fetcher: (async (url: string, init?: RequestInit) => {
      if (String(url).includes("/public")) return String(url).includes("/closed/") ? reply(410, { errors: [] })() : reply(200, { data: form })();
      sent.push(JSON.parse(String(init?.body)));
      return (answers.shift() ?? reply(201, { data: { id: "s1" } }))();
    }) as unknown as typeof fetch,
  });

const $ = <T extends Element = HTMLInputElement>(selector: string) => host.querySelector<T>(selector)!;
const ready = (selector = "form") => vi.waitFor(() => expect($(selector)).toBeTruthy());
const type = (selector: string, value: string) => {
  $(selector).value = value;
  $(selector).dispatchEvent(new Event("input", { bubbles: true }));
};
const send = () => $("form").dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
function mount(props: Record<string, unknown> = {}) {
  app = createApp({ render: () => h(LumiForm, { formId: "contact", client: client(), ...props }) });
  app.mount(host);
}

beforeEach(() => {
  host = document.body.appendChild(document.createElement("div"));
  sent = [];
  answers = [];
  form = structuredClone(FORM);
});
afterEach(() => {
  app?.unmount();
  app = undefined;
  host.remove();
  delete (window as unknown as { turnstile?: unknown }).turnstile;
});

describe("LumiForm", () => {
  it("renders the form as text, with labels, a hidden trap and no script link", async () => {
    mount();
    await ready();
    expect($("label").textContent).toContain("<b>Name</b>");
    expect($("b")).toBeNull();
    expect($('[name="email"]').type).toBe("email");
    expect($<HTMLLabelElement>(`label[for="${$('[name="email"]').id}"]`).textContent).toContain("Email");
    expect($('[name="age"]').min).toBe("18");
    expect($<HTMLSelectElement>('[name="topic"]').disabled).toBe(true);
    expect($("a")).toBeNull();
    const trap = $('[name="website"]');
    expect(trap.tabIndex).toBe(-1);
    expect(trap.closest('[aria-hidden="true"]')).toBeTruthy();
  });

  it("sends typed answers and shows the thank-you text", async () => {
    const submitted = vi.fn();
    mount({ onSubmitted: submitted });
    await ready();
    type('[name="name"]', "Ada");
    type('[name="email"]', "ada@example.com");
    type('[name="age"]', "36");
    $('[value="b"]').checked = true;
    $(".lumi-form-consent input").checked = true;
    send();
    await ready('[role="status"]');
    expect($('[role="status"]').textContent).toBe("Thanks <i>you</i>");
    expect(sent[0]).toMatchObject({ data: { name: "Ada", email: "ada@example.com", age: 36, tags: ["b"] }, consent: { version: 3, accepted: true } });
    expect(sent[0]).not.toHaveProperty("website");
    expect(submitted).toHaveBeenCalledWith({ id: "s1" });
  });

  it("puts each message at its field, and reuses the key only for the same answer", async () => {
    answers = [reply(503, {}), reply(422, { errors: [{ code: "VALIDATION", field: "data.email", message: "Invalid email" }] }), reply(429, {}, { "retry-after": "7" })];
    mount();
    await ready();
    send();
    await vi.waitFor(() => expect($('[role="alert"]').textContent).toContain("Something went wrong"));
    send();
    await vi.waitFor(() => expect($('[data-field="email"] .lumi-form-error').textContent).toBe("Invalid email"));
    expect($('[name="email"]').getAttribute("aria-invalid")).toBe("true");
    expect(document.activeElement).toBe($('[name="email"]'));
    expect(sent[1]!.idempotencyKey).toBe(sent[0]!.idempotencyKey);
    type('[name="email"]', "ada@example.com");
    send();
    await vi.waitFor(() => expect($('[role="alert"]').textContent).toContain("7 seconds"));
    expect(sent[2]!.idempotencyKey).not.toBe(sent[0]!.idempotencyKey);
    expect($('[name="email"]').hasAttribute("aria-invalid")).toBe(false);
  });

  it("waits for the human check and asks again after a refusal", async () => {
    form.challenge = { provider: "turnstile", siteKey: "0x" };
    let solve: (token: string) => void = () => {};
    const api = {
      render: vi.fn((_el: HTMLElement, o: { callback: (t: string) => void }) => {
        solve = o.callback;
        return "w1";
      }),
      reset: vi.fn(),
      remove: vi.fn(),
    };
    (window as unknown as { turnstile: unknown }).turnstile = api;
    answers = [reply(422, { errors: [{ code: "CHALLENGE_FAILED", message: "The human check failed." }] })];
    mount();
    await vi.waitFor(() => expect(api.render).toHaveBeenCalled());
    send();
    expect(sent).toHaveLength(0);
    expect($('[role="alert"]').textContent).toContain("human check");
    solve("tok");
    send();
    await vi.waitFor(() => expect(api.reset).toHaveBeenCalledWith("w1"));
    expect(sent[0]!.challengeToken).toBe("tok");
    expect($('[role="alert"]').textContent).toBe("The human check failed.");
    app!.unmount();
    app = undefined;
    expect(api.remove).toHaveBeenCalledWith("w1");
  });

  it("says when the form is closed, follows a new form id and leaves nothing behind", async () => {
    const id = ref("closed");
    app = createApp({ setup: () => { const c = client(); return () => h(LumiForm, { formId: id.value, client: c }); } });
    app.mount(host);
    await vi.waitFor(() => expect(host.textContent).toContain("no longer accepts"));
    id.value = "contact";
    await nextTick();
    await ready();
    expect(host.querySelectorAll(".lumi-form")).toHaveLength(1);
    const stop = mountForm(host, client(), "contact");
    stop();
    expect(host.querySelectorAll(".lumi-form")).toHaveLength(1);
  });
});
