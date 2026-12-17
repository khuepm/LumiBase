/**
 * Passkey ceremonies through the browser's WebAuthn API.
 *
 * The CMS speaks the JSON forms of WebAuthn (what `@simplewebauthn` produces):
 * base64url strings where the browser API wants `ArrayBuffer`s. This module
 * converts both ways and runs `navigator.credentials.get/create`. Off the
 * browser (Node, Workers, React Native) it throws `WEBAUTHN_UNSUPPORTED`;
 * native apps pass their own {@link WebAuthnAdapter} to the auth client.
 */

import { base64UrlToBytes, bytesToBase64Url } from "./encoding";
import { AuthError } from "./errors";

interface CredentialDescriptorJSON {
  id: string;
  type: "public-key";
  transports?: string[];
}

/** `PublicKeyCredentialRequestOptionsJSON` as the CMS sends it. */
export interface PasskeyRequestOptionsJSON {
  challenge: string;
  timeout?: number;
  rpId?: string;
  allowCredentials?: CredentialDescriptorJSON[];
  userVerification?: string;
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

/** `PublicKeyCredentialCreationOptionsJSON` as the CMS sends it. */
export interface PasskeyCreationOptionsJSON {
  challenge: string;
  rp: { id?: string; name: string };
  user: { id: string; name: string; displayName: string };
  pubKeyCredParams: Array<{ type: "public-key"; alg: number }>;
  timeout?: number;
  excludeCredentials?: CredentialDescriptorJSON[];
  authenticatorSelection?: Record<string, unknown>;
  attestation?: string;
  extensions?: Record<string, unknown>;
  [key: string]: unknown;
}

/** A serialised `PublicKeyCredential` (authentication or registration). */
export interface PasskeyCredentialJSON {
  id: string;
  rawId: string;
  type: "public-key";
  response: Record<string, unknown>;
  clientExtensionResults: Record<string, unknown>;
  authenticatorAttachment?: string;
}

/** Runs the two ceremonies. The default uses `navigator.credentials`. */
export interface WebAuthnAdapter {
  get(options: PasskeyRequestOptionsJSON): Promise<PasskeyCredentialJSON>;
  create(options: PasskeyCreationOptionsJSON): Promise<PasskeyCredentialJSON>;
}

interface CredentialsContainerLike {
  get(options: unknown): Promise<unknown>;
  create(options: unknown): Promise<unknown>;
}

function credentialsContainer(): CredentialsContainerLike {
  const g = globalThis as {
    window?: unknown;
    PublicKeyCredential?: unknown;
    navigator?: { credentials?: Partial<CredentialsContainerLike> };
  };
  const credentials = g.navigator?.credentials;
  if (
    typeof g.window === "undefined" ||
    typeof g.PublicKeyCredential === "undefined" ||
    typeof credentials?.get !== "function" ||
    typeof credentials.create !== "function"
  ) {
    throw new AuthError(
      "WEBAUTHN_UNSUPPORTED",
      "Passkeys need the browser WebAuthn API (navigator.credentials). On a server or in a native app, pass a `webauthn` adapter to createAuthClient.",
    );
  }
  return credentials as CredentialsContainerLike;
}

function descriptors(list: CredentialDescriptorJSON[] | undefined) {
  return list?.map((d) => ({ ...d, id: base64UrlToBytes(d.id) }));
}

function toBase64Url(value: unknown): string | undefined {
  if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return bytesToBase64Url(value as ArrayBuffer);
  return undefined;
}

interface CredentialLike {
  id: string;
  rawId: ArrayBuffer;
  type: string;
  authenticatorAttachment?: string | null;
  response: Record<string, unknown> & {
    getTransports?: () => string[];
    getPublicKey?: () => ArrayBuffer | null;
    getPublicKeyAlgorithm?: () => number;
    getAuthenticatorData?: () => ArrayBuffer;
  };
  getClientExtensionResults?: () => Record<string, unknown>;
  toJSON?: () => unknown;
}

/** Serialise a credential the way `@simplewebauthn/browser` does. */
export function credentialToJSON(credential: unknown): PasskeyCredentialJSON {
  const cred = credential as CredentialLike;
  if (typeof cred.toJSON === "function") {
    try {
      return cred.toJSON() as PasskeyCredentialJSON;
    } catch {
      /* some implementations throw on toJSON; serialise by hand */
    }
  }
  const r = cred.response;
  const response: Record<string, unknown> = { clientDataJSON: toBase64Url(r.clientDataJSON) };
  if (r.attestationObject !== undefined) {
    // Registration.
    response.attestationObject = toBase64Url(r.attestationObject);
    if (typeof r.getTransports === "function") response.transports = r.getTransports();
    if (typeof r.getPublicKeyAlgorithm === "function") response.publicKeyAlgorithm = r.getPublicKeyAlgorithm();
    if (typeof r.getPublicKey === "function") {
      const key = r.getPublicKey();
      if (key) response.publicKey = toBase64Url(key);
    }
    if (typeof r.getAuthenticatorData === "function") response.authenticatorData = toBase64Url(r.getAuthenticatorData());
  } else {
    // Authentication.
    response.authenticatorData = toBase64Url(r.authenticatorData);
    response.signature = toBase64Url(r.signature);
    const handle = toBase64Url(r.userHandle);
    if (handle) response.userHandle = handle;
  }
  return {
    id: cred.id,
    rawId: bytesToBase64Url(cred.rawId),
    type: "public-key",
    response,
    clientExtensionResults: cred.getClientExtensionResults?.() ?? {},
    ...(cred.authenticatorAttachment ? { authenticatorAttachment: cred.authenticatorAttachment } : {}),
  };
}

function mapDomError(err: unknown): never {
  const name = (err as { name?: string })?.name;
  if (name === "NotAllowedError" || name === "AbortError") {
    throw new AuthError("WEBAUTHN_CANCELLED", "The passkey prompt was dismissed or timed out.", { cause: err });
  }
  if (name === "InvalidStateError") {
    throw new AuthError("WEBAUTHN_ALREADY_REGISTERED", "This authenticator already holds a passkey for the account.", { cause: err });
  }
  throw new AuthError("WEBAUTHN_FAILED", (err as Error)?.message || "The passkey ceremony failed.", { cause: err });
}

/** The default adapter: `navigator.credentials` in a browser. */
export const browserWebAuthn: WebAuthnAdapter = {
  async get(options) {
    const credentials = credentialsContainer();
    const publicKey = {
      ...options,
      challenge: base64UrlToBytes(options.challenge),
      allowCredentials: descriptors(options.allowCredentials),
    };
    let credential: unknown;
    try {
      credential = await credentials.get({ publicKey });
    } catch (err) {
      mapDomError(err);
    }
    if (!credential) throw new AuthError("WEBAUTHN_CANCELLED", "No passkey was selected.");
    return credentialToJSON(credential);
  },
  async create(options) {
    const credentials = credentialsContainer();
    const publicKey = {
      ...options,
      challenge: base64UrlToBytes(options.challenge),
      user: { ...options.user, id: base64UrlToBytes(options.user.id) },
      excludeCredentials: descriptors(options.excludeCredentials),
    };
    let credential: unknown;
    try {
      credential = await credentials.create({ publicKey });
    } catch (err) {
      mapDomError(err);
    }
    if (!credential) throw new AuthError("WEBAUTHN_CANCELLED", "No passkey was created.");
    return credentialToJSON(credential);
  },
};
