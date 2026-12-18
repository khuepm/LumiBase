import { describe, expect, expectTypeOf, it } from "vitest";
import type { FormSubmissionInput, PublicForm as ContractPublicForm } from "@lumibase/contracts/schemas";

import { createLumiClient, LumiError } from "../../client";
import { formFieldErrors, forms, readForm, submitForm, type PublicForm, type SubmitFormOptions } from "../forms";

function client(respond: () => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return respond();
  }) as unknown as typeof fetch;
  return { c: createLumiClient({ url: "https://cms.example.test", token: "", siteId: "site_1", fetcher }), calls };
}
const json = (status: number, body: unknown, headers: Record<string, string> = {}) => () => new Response(JSON.stringify(body), { status, headers });

describe("form commands", () => {
  it("reads the public form with the site in the URL, so it can be cached", async () => {
    const { c, calls } = client(json(200, { data: { id: "f1", key: "contact" } }));
    expect((await c.request(readForm("contact"))).id).toBe("f1");
    expect(calls[0]!.url).toBe("https://cms.example.test/api/v1/forms/contact/public?site=site_1");
    expect(new Headers(calls[0]!.init.headers).has("authorization")).toBe(false);
    expect(forms.get).toBe(readForm);
  });

  it("sends an answer with its options", async () => {
    const { c, calls } = client(json(201, { data: { id: "s1" } }));
    const result = await c.request(submitForm("a/b", { name: "Ada" }, { consent: { version: 2, accepted: true }, idempotencyKey: "key-12345" }));
    expect(result).toEqual({ id: "s1" });
    expect(calls[0]!.url).toBe("https://cms.example.test/api/v1/forms/a%2Fb/submissions");
    expect(new Headers(calls[0]!.init.headers).get("content-type")).toBe("application/json");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ data: { name: "Ada" }, consent: { version: 2, accepted: true }, idempotencyKey: "key-12345" });
  });

  it("names the wrong answers of a 422", async () => {
    const { c } = client(json(422, { errors: [{ code: "VALIDATION", field: "data.email", message: "Invalid" }, { code: "VALIDATION", field: "data.email", message: "Second" }, { code: "CONSENT_REQUIRED", field: "consent", message: "Agree first" }, { code: "X", message: "Other" }] }));
    const error = await c.request(submitForm("contact", {})).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(LumiError);
    expect(formFieldErrors(error)).toEqual({ email: "Invalid", consent: "Agree first", "": "Other" });
    expect(formFieldErrors(new Error("network"))).toEqual({});
  });

  it("carries the wait of a 429", async () => {
    const { c } = client(json(429, { errors: [{ code: "RATE_LIMITED", message: "Slow down" }] }, { "retry-after": "30" }));
    await expect(c.request(submitForm("contact", {}))).rejects.toMatchObject({ status: 429, retryAfter: 30 });
  });

  it("mirrors @lumibase/contracts", () => {
    // The contract's answer must be readable as the SDK type, and the SDK's options must be accepted.
    expectTypeOf<ContractPublicForm>().toExtend<PublicForm>();
    expectTypeOf<keyof PublicForm>().toEqualTypeOf<keyof ContractPublicForm>();
    expectTypeOf<{ data: Record<string, unknown> } & SubmitFormOptions>().toExtend<FormSubmissionInput>();
    expectTypeOf<keyof SubmitFormOptions>().toEqualTypeOf<Exclude<keyof FormSubmissionInput, "data">>();
  });
});
