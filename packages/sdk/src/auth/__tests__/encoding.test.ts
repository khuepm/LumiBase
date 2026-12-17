import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";

import { base64UrlToBytes, bytesToBase64Url } from "../encoding";

describe("bytesToBase64Url", () => {
  it("encodes an ArrayBuffer from another realm (iframe, jsdom, polyfilled crypto)", () => {
    const foreign = runInNewContext("const b = new Uint8Array([251, 255, 1, 2]).buffer; b") as ArrayBuffer;
    expect(foreign instanceof ArrayBuffer).toBe(false);
    expect(bytesToBase64Url(foreign)).toBe("-_8BAg");
    expect([...base64UrlToBytes("-_8BAg")]).toEqual([251, 255, 1, 2]);
  });

  it("encodes views with an offset", () => {
    const view = new Uint8Array([0, 251, 255, 0]).subarray(1, 3);
    expect(bytesToBase64Url(view)).toBe("-_8");
  });
});
