// @vitest-environment jsdom
import axe from "axe-core";
import { act, createElement as h, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { createAuthClient } from "../../auth/client";
import { memoryStorage } from "../../auth/storage";
import { JwksCache } from "../../auth/verify";
import { createOidcClient } from "../../auth/oidc";
import { BASE, fakeCms, SITE } from "../../auth/__tests__/fake-cms";
import { CLIENT_ID, fakeIdp, IDP, REDIRECT } from "../../auth/__tests__/fake-idp";
import {
  AuthProvider,
  authThemeCss,
  OidcCallback,
  OidcProvider,
  OrganizationSwitcher,
  readOrganizations,
  SignIn,
  SignUp,
  UserButton,
} from "../../react";

beforeAll(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});

let mounted: Array<{ root: Root; el: HTMLElement }> = [];
afterEach(() => {
  for (const { root, el } of mounted) {
    act(() => root.unmount());
    el.remove();
  }
  mounted = [];
});

async function render(node: ReactElement) {
  // One <main> landmark for the page; each render gets its own container in it.
  let main = document.querySelector("main");
  if (!main) main = document.body.appendChild(document.createElement("main"));
  const el = document.createElement("div");
  main.appendChild(el);
  const root = createRoot(el);
  mounted.push({ root, el });
  await act(async () => {
    root.render(node);
  });
  return el;
}

async function settle(ms = 30) {
  await act(async () => {
    await new Promise((r) => setTimeout(r, ms));
  });
}

/** axe-core in jsdom: colour contrast needs layout jsdom does not have. */
async function expectAccessible(el: HTMLElement) {
  const results = await axe.run(el, { rules: { "color-contrast": { enabled: false } } });
  const problems = results.violations.map((v) => `${v.id}: ${v.nodes.map((n) => n.html).join(" | ")}`);
  expect(problems).toEqual([]);
}

function fill(el: HTMLElement, label: string, value: string) {
  const input = byLabel(el, label);
  input.value = value;
}

function byLabel(el: HTMLElement, label: string): HTMLInputElement {
  const found = Array.from(el.querySelectorAll("label")).find((l) => l.textContent?.startsWith(label));
  if (!found) throw new Error(`no label ${label}`);
  return el.ownerDocument.getElementById(found.htmlFor) as HTMLInputElement;
}

function button(el: HTMLElement, name: string): HTMLButtonElement {
  const found = Array.from(el.querySelectorAll("button")).find((b) => (b.getAttribute("aria-label") ?? b.textContent) === name);
  if (!found) throw new Error(`no button ${name}; have ${Array.from(el.querySelectorAll("button")).map((b) => b.textContent).join(", ")}`);
  return found;
}

async function click(target: HTMLElement) {
  await act(async () => {
    target.click();
  });
  await settle();
}

async function key(target: Element, k: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: k, bubbles: true }));
  });
}

async function oidcSetup(extra: Partial<Parameters<typeof createOidcClient>[0]> = {}) {
  const idp = await fakeIdp();
  const opened: string[] = [];
  const oidc = createOidcClient({
    issuer: IDP,
    clientId: CLIENT_ID,
    redirectUri: REDIRECT,
    fetcher: idp.fetcher,
    storage: memoryStorage(),
    crossTab: false,
    autoRefresh: false,
    jwksCache: new JwksCache(),
    openUrl: (url, ctx) => {
      opened.push(url);
      return ctx.kind === "sign_in" ? idp.authorize(url) : undefined;
    },
    ...extra,
  });
  await oidc.ready;
  return { idp, oidc, opened };
}

function cmsSetup() {
  const cms = fakeCms();
  cms.addUser("ada@example.test");
  cms.addUser("totp@example.test", "Secret-pass-1", { totp: true });
  const auth = createAuthClient({ url: BASE, siteId: SITE, fetcher: cms.fetcher, storage: memoryStorage(), crossTab: false, autoRefresh: false });
  return { cms, auth };
}

describe("<SignIn/> and <SignUp/>: hosted login (default)", () => {
  it("redirects to the provider and is accessible", async () => {
    const { oidc, opened } = await oidcSetup();
    const el = await render(h(OidcProvider, { client: oidc }, h(SignIn, { returnTo: "/account" })));
    await expectAccessible(el);
    expect(el.querySelector("[data-lb-auth]")).not.toBeNull();
    // Unstyled by default: no inline styles.
    expect(el.querySelector("[style]")).toBeNull();
    await click(button(el, "Sign in"));
    expect(opened[0]!.startsWith(`${IDP}/authorize?`)).toBe(true);
    // The code exchange and ID-token check (WebCrypto) can outlast a fixed
    // settle under CPU load: wait for the state itself, then let React render.
    await vi.waitFor(() => expect(oidc.getState().status).toBe("signed_in"), { timeout: 5_000, interval: 10 });
    await settle();
    // Signed in: renders nothing by default.
    expect(el.textContent).toBe("");
  });

  it("SignUp asks the provider for its sign-up page", async () => {
    const { oidc, opened } = await oidcSetup();
    const el = await render(h(SignUp, { oidc }));
    await expectAccessible(el);
    await click(button(el, "Create account"));
    expect(opened[0]).toContain("prompt=create");
  });

  it("shows provider errors in an alert", async () => {
    const { oidc } = await oidcSetup({ openUrl: () => `${REDIRECT}?state=nope&code=x` });
    const el = await render(h(SignIn, { oidc }));
    await click(button(el, "Sign in"));
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/not started here/);
    await expectAccessible(el);
  });

  it("<OidcCallback/> finishes the sign-in once and hands over returnTo", async () => {
    const { idp, oidc } = await oidcSetup({ openUrl: () => undefined });
    const out = await oidc.signIn({ returnTo: "/after" });
    const callback = idp.authorize(out.status === "redirected" ? out.url : "");
    const onSignedIn = vi.fn();
    const el = await render(h(OidcProvider, { client: oidc }, h(OidcCallback, { url: callback, onSignedIn })));
    expect(el.querySelector('[role="status"]')).not.toBeNull();
    await settle(50);
    expect(onSignedIn).toHaveBeenCalledTimes(1);
    expect(onSignedIn.mock.calls[0]![1]).toBe("/after");
    expect(idp.stats.tokenCalls).toBe(1);
  });
});

describe("<SignIn/> and <SignUp/>: embedded forms", () => {
  it("signs in with email and password; every field is labelled", async () => {
    const { auth } = cmsSetup();
    const onSignedIn = vi.fn();
    const el = await render(h(AuthProvider, { client: auth }, h(SignIn, { onSignedIn })));
    await expectAccessible(el);
    expect(document.activeElement).toBe(byLabel(el, "Email"));
    expect(byLabel(el, "Password").autocomplete).toBe("current-password");
    fill(el, "Email", "ada@example.test");
    fill(el, "Password", "Secret-pass-1");
    await click(button(el, "Sign in"));
    expect(onSignedIn).toHaveBeenCalled();
    expect(auth.getState().status).toBe("signed_in");
  });

  it("wrong password: alert linked to the fields; TOTP step moves focus and restarts after a wrong code", async () => {
    const { auth } = cmsSetup();
    const el = await render(h(SignIn, { auth }));
    fill(el, "Email", "ada@example.test");
    fill(el, "Password", "wrong");
    await click(button(el, "Sign in"));
    const alert = el.querySelector('[role="alert"]')!;
    expect(alert).not.toBeNull();
    expect(byLabel(el, "Email").getAttribute("aria-describedby")).toBe(alert.id);
    await expectAccessible(el);

    fill(el, "Email", "totp@example.test");
    fill(el, "Password", "Secret-pass-1");
    await click(button(el, "Sign in"));
    const code = byLabel(el, "Authentication code");
    expect(document.activeElement).toBe(code);
    expect(code.autocomplete).toBe("one-time-code");
    await expectAccessible(el);
    code.value = "000000";
    await click(button(el, "Verify"));
    // The challenge is spent: back to step one with an explanation.
    expect(el.querySelector('[role="alert"]')?.textContent).toMatch(/Sign in again/);
    expect(document.activeElement).toBe(byLabel(el, "Email"));

    fill(el, "Email", "totp@example.test");
    fill(el, "Password", "Secret-pass-1");
    await click(button(el, "Sign in"));
    byLabel(el, "Authentication code").value = "123456";
    await click(button(el, "Verify"));
    expect(auth.getState().status).toBe("signed_in");
  });

  it("SignUp embedded creates the account and announces the next step", async () => {
    const { auth, cms } = cmsSetup();
    const el = await render(h(SignUp, { auth }));
    await expectAccessible(el);
    fill(el, "First name", "Grace");
    fill(el, "Email", "grace@example.test");
    fill(el, "Password", "Secret-pass-1");
    await click(button(el, "Create account"));
    const status = el.querySelector('[role="status"]')!;
    expect(status.textContent).toMatch(/Check your email/);
    expect(document.activeElement).toBe(status);
    expect(cms.users.has("grace@example.test")).toBe(true);
    await expectAccessible(el);
  });

  it("explains a missing client instead of rendering an empty control", async () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(render(h(SignIn, { mode: "redirect" }))).rejects.toThrow(/needs an OIDC client/);
    spy.mockRestore();
  });
});

describe("<UserButton/>", () => {
  it("renders nothing signed out; a menu button with keyboard support signed in", async () => {
    const { oidc, idp } = await oidcSetup();
    const el = await render(h(UserButton, { oidc, menuItems: [{ label: "Profile", onSelect: () => {} }] }));
    expect(el.innerHTML).toBe("");
    await act(async () => {
      await oidc.signIn();
    });
    const trigger = button(el, "Account: Ada Lovelace");
    expect(trigger.getAttribute("aria-haspopup")).toBe("menu");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(el.querySelector(".lb-auth-avatar")?.textContent).toBe("AL");
    await expectAccessible(el);

    trigger.focus();
    await key(trigger, "ArrowDown");
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const menu = el.querySelector('[role="menu"]')!;
    expect(menu.getAttribute("aria-labelledby")).toBe(trigger.id);
    const items = Array.from(menu.querySelectorAll('[role="menuitem"]')) as HTMLElement[];
    expect(items.map((i) => i.textContent)).toEqual(["Profile", "Sign out"]);
    expect(document.activeElement).toBe(items[0]);
    await expectAccessible(el);
    await key(menu, "ArrowDown");
    expect(document.activeElement).toBe(items[1]);
    await key(menu, "ArrowDown");
    expect(document.activeElement).toBe(items[0]);
    await key(menu, "End");
    expect(document.activeElement).toBe(items[1]);
    await key(menu, "Escape");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);

    await key(trigger, "ArrowUp");
    expect(document.activeElement?.textContent).toBe("Sign out");
    await click(document.activeElement as HTMLElement);
    expect(oidc.getState().status).toBe("signed_out");
    expect(idp.stats.revoked.length).toBe(1);
    expect(el.innerHTML).toBe("");
  });

  it("works with the embedded auth client too", async () => {
    const { auth } = cmsSetup();
    await auth.signIn.password({ email: "ada@example.test", password: "Secret-pass-1" });
    const el = await render(h(AuthProvider, { client: auth }, h(UserButton, {})));
    expect(button(el, "Account: ada@example.test")).toBeTruthy();
    await expectAccessible(el);
  });
});

describe("<OrganizationSwitcher/>", () => {
  it("reads org claims and switches through the provider", async () => {
    const { oidc, opened } = await oidcSetup();
    await oidc.signIn();
    const el = await render(h(OidcProvider, { client: oidc }, h(OrganizationSwitcher, {})));
    const select = byLabel(el, "Organization") as unknown as HTMLSelectElement;
    expect(select.tagName).toBe("SELECT");
    expect(Array.from(select.options).map((o) => o.textContent)).toEqual(["Analytical Engines", "Difference Ltd"]);
    expect(select.value).toBe("org_1");
    await expectAccessible(el);
    await act(async () => {
      select.value = "org_2";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(opened.at(-1)).toContain("organization=org_2");
  });

  it("degrades gracefully: no org claims → nothing; one org → plain text, never an empty list", async () => {
    const { auth } = cmsSetup();
    await auth.signIn.password({ email: "ada@example.test", password: "Secret-pass-1" });
    const none = await render(h(OrganizationSwitcher, { auth }));
    expect(none.innerHTML).toBe("");
    const fallback = await render(h(OrganizationSwitcher, { auth, fallback: "Personal account" }));
    expect(fallback.textContent).toBe("Personal account");
    const one = await render(
      h(OrganizationSwitcher, { auth, getOrganizations: () => ({ current: { id: "o1", name: "Solo" }, organizations: [] }) }),
    );
    expect(one.querySelector("select")).toBeNull();
    expect(one.textContent).toBe("Organization: Solo");
    await expectAccessible(one);
  });

  it("readOrganizations understands common claim shapes", () => {
    expect(readOrganizations({ org_id: "a", org_name: "A" })).toEqual({ current: { id: "a", name: "A" }, organizations: [{ id: "a", name: "A" }] });
    expect(readOrganizations({ orgs: ["a", "b"], org_id: "b" }).organizations.map((o) => o.id)).toEqual(["a", "b"]);
    expect(readOrganizations({ organizations: { a: { name: "A" }, b: "B" } }).organizations).toEqual([
      { id: "a", name: "A" },
      { id: "b", name: "B" },
    ]);
    expect(readOrganizations({})).toEqual({ current: null, organizations: [] });
    expect(readOrganizations({ organizations: [null, 3, {}] })).toEqual({ current: null, organizations: [] });
  });
});

describe("theme", () => {
  it("is plain CSS driven by variables, scoped to the components", () => {
    expect(authThemeCss).toContain("--lb-auth-primary");
    expect(authThemeCss).toContain("[data-lb-auth]");
    expect(authThemeCss).not.toMatch(/@import|url\(/);
  });
});

describe("<OidcCallback/>: default navigation after sign-in", () => {
  it("goes only to a path on this origin: never javascript:, data: or another site", async () => {
    const { callbackTarget } = await import("../oidc");
    const here = "https://app.example.test/callback?code=x&state=y";
    expect(callbackTarget("/dashboard?tab=1#top", here)).toBe("/dashboard?tab=1#top");
    expect(callbackTarget("https://app.example.test/account", here)).toBe("https://app.example.test/account");
    expect(callbackTarget(null, here)).toBe("/");
    for (const evil of [
      "javascript:alert(document.domain)",
      " javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "https://evil.example/",
      "//evil.example/",
      "/\\evil.example/",
      "\\\\evil.example",
      "/\tjavascript:alert(1)",
      "http://app.example.test/downgrade",
    ]) {
      expect(callbackTarget(evil, here), evil).toBe("/");
    }
  });
});
