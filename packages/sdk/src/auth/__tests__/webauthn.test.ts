import { afterEach, describe, expect, it, vi } from "vitest";

import { base64UrlToBytes, bytesToBase64Url } from "../encoding";
import { AuthError } from "../errors";
import { browserWebAuthn, credentialToJSON } from "../webauthn";

const g = globalThis as Record<string, unknown>;
const saved = { window: g.window, PublicKeyCredential: g.PublicKeyCredential, navigator: g.navigator };

function stubBrowser(credentials: { get: (o: unknown) => Promise<unknown>; create: (o: unknown) => Promise<unknown> }) {
  g.window = globalThis;
  g.PublicKeyCredential = function PublicKeyCredential() {};
  Object.defineProperty(globalThis, "navigator", { value: { credentials }, configurable: true, writable: true });
}

afterEach(() => {
  g.window = saved.window;
  g.PublicKeyCredential = saved.PublicKeyCredential;
  Object.defineProperty(globalThis, "navigator", { value: saved.navigator, configurable: true, writable: true });
});

const bytes = (s: string) => new TextEncoder().encode(s).buffer as ArrayBuffer;

describe("browserWebAuthn", () => {
  it("throws WEBAUTHN_UNSUPPORTED off the browser", async () => {
    await expect(browserWebAuthn.get({ challenge: "AA" })).rejects.toMatchObject({ code: "WEBAUTHN_UNSUPPORTED" });
    await expect(
      browserWebAuthn.create({ challenge: "AA", rp: { name: "x" }, user: { id: "AA", name: "a", displayName: "a" }, pubKeyCredParams: [] }),
    ).rejects.toBeInstanceOf(AuthError);
  });

  it("get: decodes the options and serialises the assertion", async () => {
    const get = vi.fn(async (_o: unknown) => ({
      id: "cred-1",
      rawId: bytes("raw-1"),
      type: "public-key",
      authenticatorAttachment: "platform",
      response: { clientDataJSON: bytes("cdj"), authenticatorData: bytes("ad"), signature: bytes("sig"), userHandle: bytes("uh") },
      getClientExtensionResults: () => ({}),
    }));
    stubBrowser({ get, create: vi.fn() });
    const out = await browserWebAuthn.get({
      challenge: bytesToBase64Url(bytes("challenge")),
      allowCredentials: [{ id: bytesToBase64Url(bytes("cred-1")), type: "public-key" }],
      rpId: "app.example.test",
    });
    const publicKey = (get.mock.calls[0]![0] as { publicKey: { challenge: Uint8Array; allowCredentials: Array<{ id: Uint8Array }>; rpId: string } }).publicKey;
    expect(new TextDecoder().decode(publicKey.challenge)).toBe("challenge");
    expect(new TextDecoder().decode(publicKey.allowCredentials[0]!.id)).toBe("cred-1");
    expect(publicKey.rpId).toBe("app.example.test");
    expect(out).toEqual({
      id: "cred-1",
      rawId: bytesToBase64Url(bytes("raw-1")),
      type: "public-key",
      authenticatorAttachment: "platform",
      clientExtensionResults: {},
      response: {
        clientDataJSON: bytesToBase64Url(bytes("cdj")),
        authenticatorData: bytesToBase64Url(bytes("ad")),
        signature: bytesToBase64Url(bytes("sig")),
        userHandle: bytesToBase64Url(bytes("uh")),
      },
    });
  });

  it("create: decodes user.id and serialises the attestation", async () => {
    const create = vi.fn(async (_o: unknown) => ({
      id: "cred-2",
      rawId: bytes("raw-2"),
      type: "public-key",
      response: {
        clientDataJSON: bytes("cdj"),
        attestationObject: bytes("att"),
        getTransports: () => ["internal"],
        getPublicKeyAlgorithm: () => -7,
        getPublicKey: () => bytes("pk"),
        getAuthenticatorData: () => bytes("ad"),
      },
      getClientExtensionResults: () => ({ credProps: { rk: true } }),
    }));
    stubBrowser({ get: vi.fn(), create });
    const out = await browserWebAuthn.create({
      challenge: bytesToBase64Url(bytes("c")),
      rp: { name: "App" },
      user: { id: bytesToBase64Url(bytes("user-1")), name: "a", displayName: "A" },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      excludeCredentials: [{ id: bytesToBase64Url(bytes("old")), type: "public-key" }],
    });
    const publicKey = (create.mock.calls[0]![0] as { publicKey: { user: { id: Uint8Array }; excludeCredentials: Array<{ id: Uint8Array }> } }).publicKey;
    expect(new TextDecoder().decode(publicKey.user.id)).toBe("user-1");
    expect(new TextDecoder().decode(publicKey.excludeCredentials[0]!.id)).toBe("old");
    expect(out.response).toEqual({
      clientDataJSON: bytesToBase64Url(bytes("cdj")),
      attestationObject: bytesToBase64Url(bytes("att")),
      transports: ["internal"],
      publicKeyAlgorithm: -7,
      publicKey: bytesToBase64Url(bytes("pk")),
      authenticatorData: bytesToBase64Url(bytes("ad")),
    });
    expect(out.clientExtensionResults).toEqual({ credProps: { rk: true } });
  });

  it("maps a dismissed prompt and a duplicate authenticator to their codes", async () => {
    const domError = (name: string) => Object.assign(new Error(name), { name });
    stubBrowser({
      get: async () => {
        throw domError("NotAllowedError");
      },
      create: async () => {
        throw domError("InvalidStateError");
      },
    });
    await expect(browserWebAuthn.get({ challenge: "AA" })).rejects.toMatchObject({ code: "WEBAUTHN_CANCELLED" });
    await expect(
      browserWebAuthn.create({ challenge: "AA", rp: { name: "x" }, user: { id: "AA", name: "a", displayName: "a" }, pubKeyCredParams: [] }),
    ).rejects.toMatchObject({ code: "WEBAUTHN_ALREADY_REGISTERED" });
  });

  it("prefers the credential's own toJSON when the browser has it", () => {
    const json = { id: "x", rawId: "x", type: "public-key", response: {}, clientExtensionResults: {} };
    expect(credentialToJSON({ toJSON: () => json })).toBe(json);
  });
});

describe("base64url", () => {
  it("round-trips and rejects non-base64url input", () => {
    const data = new Uint8Array([0, 251, 255, 62, 63]);
    expect(Array.from(base64UrlToBytes(bytesToBase64Url(data)))).toEqual(Array.from(data));
    expect(() => base64UrlToBytes("not+base64/")).toThrow(TypeError);
  });
});
