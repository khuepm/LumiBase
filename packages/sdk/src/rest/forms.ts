/**
 * SDK commands for public forms (#925): read a form as a visitor may see it,
 * and send an answer. Command factories `(client) => Promise<T>`, like the
 * rest of the REST module.
 *
 * Both endpoints are public. They never read a token, so a site can use them
 * from the browser with a client that has none.
 *
 * The SDK has no runtime dependencies, so these types mirror the CMS
 * contracts (`@lumibase/contracts` `forms.ts`); `__tests__/forms.test.ts`
 * fails the SDK typecheck when the two drift.
 */

import type { LumiClient } from "../client";

export interface PublicFormField {
  name: string;
  type: "string" | "text" | "integer" | "decimal" | "boolean" | "date" | "json";
  interface: string;
  label: string;
  note: string | null;
  required: boolean;
  options: {
    choices?: Array<{ value: string; text: string }>;
    placeholder?: string;
    minLength?: number;
    maxLength?: number;
  };
  rules: Array<{ rule: string; options?: unknown }>;
}

export interface PublicForm {
  id: string;
  key: string;
  name: string;
  fields: PublicFormField[];
  /** Send `version` back with the answer, so the stored consent names the text that was shown. */
  consent: { version: number; text: string; url: string | null; required: boolean } | null;
  success: { message: string | null; redirectUrl: string | null };
  /** Set when the form needs a human check; pass the widget's token as `challengeToken`. */
  challenge: { provider: "turnstile" | "hcaptcha"; siteKey: string } | null;
}

export interface SubmitFormOptions {
  /** What the visitor answered to `form.consent`. */
  consent?: { version: number; accepted: boolean };
  /** Token of the Turnstile or hCaptcha widget. */
  challengeToken?: string;
  /** Sending the same key again stores nothing new, so a retry is safe. */
  idempotencyKey?: string;
  /** Milliseconds between showing the form and sending it; very fast answers count as spam. */
  elapsedMs?: number;
  /** Value of the hidden honeypot field. Leave it out when you render none. */
  website?: string;
}

/**
 * `GET /api/v1/forms/:formId/public`. `formId` is the id or the key of the
 * form. Rejects with 404 (no such form, or a draft) or 410 (closed).
 */
export function readForm(formId: string) {
  return async (client: LumiClient<any>): Promise<PublicForm> => {
    // The site is in the URL as well, so a shared cache may keep the answer.
    const query = new URLSearchParams({ site: client.siteId });
    const res = await client.rawRequest<PublicForm>(`/api/v1/forms/${encodeURIComponent(formId)}/public?${query}`);
    return res.data;
  };
}

/**
 * `POST /api/v1/forms/:formId/submissions`. Rejects with a `LumiError`: 422
 * names each wrong answer (`formFieldErrors`), 429 carries `retryAfter`.
 */
export function submitForm(formId: string, data: Record<string, unknown>, options: SubmitFormOptions = {}) {
  return async (client: LumiClient<any>): Promise<{ id: string }> => {
    const res = await client.rawRequest<{ id: string }>(`/api/v1/forms/${encodeURIComponent(formId)}/submissions`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ data, ...options }),
    });
    return res.data;
  };
}

/** The same two commands under one name: `client.request(forms.get('contact'))`. */
export const forms = { get: readForm, submit: submitForm };

/** Messages of a refused submission per field name; `""` holds the ones that belong to no field. */
export function formFieldErrors(error: unknown): Record<string, string> {
  const errors = (error as { body?: { errors?: Array<{ field?: string; message?: string }> } } | null)?.body?.errors;
  const out: Record<string, string> = {};
  if (!Array.isArray(errors)) return out;
  for (const e of errors) {
    const field = e.field?.startsWith("data.") ? e.field.slice(5).split(".")[0]! : (e.field ?? "");
    out[field] ??= e.message ?? "";
  }
  return out;
}
