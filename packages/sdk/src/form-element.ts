/**
 * `mountForm` (#925): render a LumiBase form into an element, with the
 * honeypot, the human check, error messages and the thank-you text. The Vue,
 * Svelte and Astro packages wrap this one function, so a form behaves the same
 * everywhere. It ships no styles; every element has a `lumi-form-*` class.
 *
 * Text from the form definition is only ever set as text, never as HTML.
 */

import { LumiError, type LumiClient } from "./client";
import { formFieldErrors, readForm, submitForm, type PublicForm, type PublicFormField } from "./rest/forms";

export interface FormLabels {
  submit: string;
  sending: string;
  success: string;
  /** The form could not be loaded, or sending failed for a reason the visitor cannot fix. */
  failed: string;
  closed: string;
  /** Too many answers; `{seconds}` is replaced. */
  busy: string;
  /** The human check is not finished. */
  challenge: string;
  privacy: string;
}

const LABELS: FormLabels = {
  submit: "Send",
  sending: "Sending…",
  success: "Thank you. We have received your answer.",
  failed: "Something went wrong. Please try again later.",
  closed: "This form no longer accepts answers.",
  busy: "Too many answers right now. Please try again in {seconds} seconds.",
  challenge: "Please complete the human check.",
  privacy: "Privacy policy",
};

export interface MountFormOptions {
  labels?: Partial<FormLabels>;
  /** Go to the form's redirect address after sending. Default `true`. */
  redirect?: boolean;
  onLoad?: (form: PublicForm) => void;
  onSubmitted?: (result: { id: string }) => void;
  onError?: (error: unknown) => void;
}

interface ChallengeApi {
  render(target: HTMLElement, options: Record<string, unknown>): string;
  reset(id?: string): void;
  remove?(id: string): void;
}

const PROVIDERS = {
  turnstile: { global: "turnstile", src: "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit" },
  hcaptcha: { global: "hcaptcha", src: "https://js.hcaptcha.com/1/api.js?render=explicit" },
} as const;

const loading = new Map<string, Promise<ChallengeApi>>();

function loadChallenge(provider: keyof typeof PROVIDERS): Promise<ChallengeApi> {
  const { global, src } = PROVIDERS[provider];
  const ready = () => (window as unknown as Record<string, ChallengeApi | undefined>)[global];
  const present = ready();
  if (present) return Promise.resolve(present);
  let pending = loading.get(src);
  if (!pending) {
    pending = new Promise<ChallengeApi>((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.onload = () => {
        const api = ready();
        if (api) resolve(api);
        else reject(new Error(`${global} did not load`));
      };
      script.onerror = () => reject(new Error(`${global} did not load`));
      add(document.head, script);
    }).catch((error: unknown) => {
      loading.delete(src); // Let the next form try again.
      throw error;
    });
    loading.set(src, pending);
  }
  return pending;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/**
 * `ParentNode.append`. Projects that also load the Workers types see another
 * signature for it, so the SDK does not rely on that one.
 */
function add(parent: Node, ...children: Array<Node | string>): void {
  for (const child of children) parent.appendChild(typeof child === "string" ? document.createTextNode(child) : child);
}

/** An http(s) address, resolved against the page; anything else is ignored. */
function webUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value, window.location.href);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : null;
  } catch {
    return null;
  }
}

interface FieldView {
  node: HTMLElement;
  read: () => unknown;
  fail: (message: string | null) => void;
  focus: () => void;
}

let sequence = 0;

function fieldView(field: PublicFormField, id: string): FieldView {
  const grouped = field.interface === "select-radio" || field.interface.startsWith("select-multiple");
  const node = el(grouped ? "fieldset" : "div", "lumi-form-field");
  node.dataset.field = field.name;
  const label = grouped ? el("legend", "lumi-form-label", field.label) : el("label", "lumi-form-label", field.label);
  if (!grouped) (label as HTMLLabelElement).htmlFor = id;
  if (field.required) {
    const mark = el("span", "lumi-form-required", " *");
    mark.setAttribute("aria-hidden", "true");
    add(label, mark);
  }
  const controls: Array<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement> = [];
  const rule = (name: string) => field.rules.find((r) => r.rule === name);
  let read: () => unknown;

  if (grouped) {
    const multiple = field.interface !== "select-radio";
    add(node, label);
    const inputs = (field.options.choices ?? []).map((choice) => {
      const row = el("label", "lumi-form-choice");
      const input = el("input", "");
      input.type = multiple ? "checkbox" : "radio";
      input.name = field.name;
      input.value = choice.value;
      add(row, input, ` ${choice.text}`);
      add(node, row);
      return input;
    });
    if (!multiple && field.required) for (const input of inputs) input.required = true;
    controls.push(...inputs);
    read = () => {
      const picked = inputs.filter((i) => i.checked).map((i) => i.value);
      if (picked.length === 0) return undefined;
      return multiple ? picked : picked[0];
    };
  } else if (field.interface === "select-dropdown") {
    const select = el("select", "lumi-form-input");
    const choices = field.options.choices ?? [];
    // A list never opens empty.
    add(select, new Option(choices.length === 0 ? "No item" : (field.options.placeholder ?? ""), ""));
    select.disabled = choices.length === 0;
    for (const choice of choices) add(select, new Option(choice.text, choice.value));
    controls.push(select);
    read = () => select.value || undefined;
  } else if (field.interface === "textarea") {
    const area = el("textarea", "lumi-form-input");
    area.rows = 5;
    controls.push(area);
    read = () => area.value || undefined;
  } else {
    const input = el("input", "lumi-form-input");
    const numeric = field.type === "integer" || field.type === "decimal";
    if (field.type === "boolean") input.type = "checkbox";
    else if (numeric) {
      input.type = "number";
      input.step = field.type === "integer" ? "1" : "any";
      const min = rule("min")?.options;
      const max = rule("max")?.options;
      if (typeof min === "number") input.min = String(min);
      if (typeof max === "number") input.max = String(max);
    } else if (field.type === "date") input.type = "date";
    else input.type = rule("email") ? "email" : rule("url") ? "url" : "text";
    if (input.type === "email") input.autocomplete = "email";
    controls.push(input);
    read = () => {
      if (field.type === "boolean") return input.checked;
      if (input.value === "") return undefined;
      return numeric ? Number(input.value) : input.value;
    };
  }

  const error = el("p", "lumi-form-error");
  error.id = `${id}-error`;
  error.hidden = true;
  const note = field.note ? el("p", "lumi-form-note", field.note) : null;
  if (note) note.id = `${id}-note`;
  for (const control of controls) {
    if (!grouped) {
      control.id = id;
      control.name = field.name;
      // `required` on a checkbox would mean "must be yes".
      control.required = field.required && field.type !== "boolean";
      // Length limits stay on the server: it counts characters, the browser UTF-16 units.
      if (!(control instanceof HTMLSelectElement) && field.options.placeholder) control.placeholder = field.options.placeholder;
    }
    control.setAttribute("aria-describedby", [note?.id, error.id].filter(Boolean).join(" "));
  }
  if (!grouped) add(node, label, ...controls);
  if (note) add(node, note);
  add(node, error);
  return {
    node,
    read,
    fail(message) {
      error.textContent = message ?? "";
      error.hidden = message === null;
      for (const control of controls) {
        if (message === null) control.removeAttribute("aria-invalid");
        else control.setAttribute("aria-invalid", "true");
      }
    },
    focus: () => controls[0]?.focus(),
  };
}

function honeypot(): HTMLInputElement {
  const input = el("input", "");
  input.type = "text";
  input.name = "website";
  input.tabIndex = -1;
  input.autocomplete = "off";
  return input;
}

/**
 * Render form `formId` (id or key) inside `target`. Browser only: on a server
 * it does nothing. Returns a function that removes the form again.
 */
export function mountForm(target: HTMLElement, client: LumiClient<any>, formId: string, options: MountFormOptions = {}): () => void {
  if (typeof document === "undefined") return () => {};
  const labels = { ...LABELS, ...options.labels };
  const root = el("div", "lumi-form");
  root.setAttribute("aria-busy", "true");
  add(target, root);
  let gone = false;
  let cleanup = () => {};

  const notice = (text: string, role: "status" | "alert") => {
    const p = el("p", role === "alert" ? "lumi-form-error" : "lumi-form-success", text);
    p.setAttribute("role", role);
    p.tabIndex = -1;
    root.replaceChildren(p);
    return p;
  };

  void client.request(readForm(formId)).then(
    (form) => {
      if (gone) return;
      root.removeAttribute("aria-busy");
      cleanup = build(form);
      options.onLoad?.(form);
    },
    (error: unknown) => {
      if (gone) return;
      root.removeAttribute("aria-busy");
      notice(error instanceof LumiError && error.status === 410 ? labels.closed : labels.failed, "alert");
      options.onError?.(error);
    },
  );

  function build(form: PublicForm): () => void {
    const id = `lumi-form-${(sequence += 1)}`;
    const shownAt = Date.now();
    const node = el("form", "lumi-form-body");
    node.setAttribute("aria-label", form.name);
    const views = new Map(form.fields.map((f, i) => [f.name, fieldView(f, `${id}-${i}`)]));
    for (const view of views.values()) add(node, view.node);

    let accepted: HTMLInputElement | null = null;
    if (form.consent) {
      const row = el("label", "lumi-form-consent");
      accepted = el("input", "");
      accepted.type = "checkbox";
      accepted.required = form.consent.required;
      add(row, accepted, " ", el("span", "", form.consent.text));
      add(node, row);
      const href = webUrl(form.consent.url);
      if (href) {
        const link = el("a", "lumi-form-privacy", labels.privacy);
        link.href = href;
        link.target = "_blank";
        link.rel = "noopener";
        add(node, link);
      }
    }

    // People never see this field; scripts that fill in everything do.
    const trap = honeypot();
    const hidden = el("div", "");
    hidden.setAttribute("aria-hidden", "true");
    Object.assign(hidden.style, { position: "absolute", left: "-10000px", width: "1px", height: "1px", overflow: "hidden" });
    add(hidden, trap);
    add(node, hidden);

    let token: string | undefined;
    let challenge: { api: ChallengeApi; widget: string } | null = null;
    if (form.challenge) {
      const box = el("div", "lumi-form-challenge");
      add(node, box);
      const forget = () => {
        token = undefined;
      };
      loadChallenge(form.challenge.provider).then(
        (api) => {
          if (gone) return;
          const widget = api.render(box, {
            sitekey: form.challenge!.siteKey,
            // Echoed by Turnstile; the server refuses a token solved for something else.
            ...(form.challenge!.provider === "turnstile" ? { action: "lumibase-form" } : {}),
            callback: (value: string) => {
              token = value;
            },
            "expired-callback": forget,
            "error-callback": forget,
          });
          challenge = { api, widget };
        },
        (error: unknown) => options.onError?.(error),
      );
    }

    const message = el("p", "lumi-form-error");
    message.setAttribute("role", "alert");
    const button = el("button", "lumi-form-submit", labels.submit);
    button.type = "submit";
    add(node, message, button);

    // A retry of the same answer stores it once; a changed answer is a new one.
    let key: string | undefined;
    node.addEventListener("input", () => {
      key = undefined;
    });

    const send = async () => {
      if (button.disabled) return;
      message.textContent = "";
      for (const view of views.values()) view.fail(null);
      if (form.challenge && !token) {
        message.textContent = labels.challenge;
        return;
      }
      const data: Record<string, unknown> = {};
      for (const [name, view] of views) {
        const value = view.read();
        if (value !== undefined) data[name] = value;
      }
      // Only secure pages have `randomUUID`; without it a retry may store twice.
      key ??= globalThis.crypto?.randomUUID?.();
      button.disabled = true;
      button.textContent = labels.sending;
      try {
        const result = await client.request(
          submitForm(form.id, data, {
            elapsedMs: Date.now() - shownAt,
            ...(form.consent && accepted ? { consent: { version: form.consent.version, accepted: accepted.checked } } : {}),
            ...(token ? { challengeToken: token } : {}),
            ...(key ? { idempotencyKey: key } : {}),
            ...(trap.value ? { website: trap.value } : {}),
          }),
        );
        if (gone) return;
        options.onSubmitted?.(result);
        notice(form.success.message ?? labels.success, "status").focus();
        const next = options.redirect === false ? null : webUrl(form.success.redirectUrl);
        if (next) window.location.assign(next);
      } catch (error) {
        if (gone) return;
        options.onError?.(error);
        button.disabled = false;
        button.textContent = labels.submit;
        // A challenge token works once.
        token = undefined;
        challenge?.api.reset(challenge.widget);
        message.textContent = explain(error);
      }
    };

    const explain = (error: unknown): string => {
      if (!(error instanceof LumiError)) return labels.failed;
      if (error.status === 429) return labels.busy.replace("{seconds}", String(error.retryAfter ?? 60));
      if (error.status === 410) return labels.closed;
      if (error.status !== 422) return labels.failed;
      const rest: string[] = [];
      let first: FieldView | undefined;
      for (const [name, text] of Object.entries(formFieldErrors(error))) {
        const view = views.get(name);
        if (view) {
          view.fail(text);
          first ??= view;
        } else rest.push(text);
      }
      first?.focus();
      return rest.join(" ") || (first ? "" : labels.failed);
    };

    node.addEventListener("submit", (event) => {
      event.preventDefault();
      void send();
    });
    root.replaceChildren(node);
    return () => {
      if (challenge) challenge.api.remove?.(challenge.widget);
    };
  }

  return () => {
    if (gone) return;
    gone = true;
    cleanup();
    root.remove();
  };
}
