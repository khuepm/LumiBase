/**
 * base64url and JWT helpers shared by the auth client, the WebAuthn bridge and
 * `verifyAccessToken`. Plain Web APIs only (`atob`/`btoa`, `TextEncoder`), so
 * they run in browsers, Workers, Deno, Bun and Node ≥ 18 alike.
 */

export function base64UrlToBytes(input: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(input)) throw new TypeError("Not base64url");
  const base64 = input.replace(/-/g, "+").replace(/_/g, "/");
  const padded = base64 + "===".slice((base64.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(new ArrayBuffer(binary.length));
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function bytesToBase64Url(input: ArrayBuffer | ArrayBufferView): string {
  // `ArrayBuffer.isView`, not `instanceof ArrayBuffer`: a buffer from another
  // realm (an iframe, jsdom, a polyfilled crypto) fails `instanceof` and would
  // otherwise encode as an empty string.
  const bytes = ArrayBuffer.isView(input)
    ? new Uint8Array(input.buffer, input.byteOffset, input.byteLength)
    : new Uint8Array(input);
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]!);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64UrlToString(input: string): string {
  return new TextDecoder().decode(base64UrlToBytes(input));
}

/** Claims the SDK reads; every other claim passes through untouched. */
export interface JwtClaims {
  iss?: string;
  sub?: string;
  aud?: string | string[];
  exp?: number;
  nbf?: number;
  iat?: number;
  jti?: string;
  [claim: string]: unknown;
}

export interface JwtHeader {
  alg?: string;
  kid?: string;
  typ?: string;
  [key: string]: unknown;
}

export interface DecodedJwt {
  header: JwtHeader;
  claims: JwtClaims;
  /** `header.payload`, the bytes the signature covers. */
  signingInput: string;
  signature: Uint8Array<ArrayBuffer>;
}

/** Hard cap on what we parse: a session token is well under 4 KiB. */
export const MAX_TOKEN_LENGTH = 8192;

function parseJsonObject(text: string): Record<string, unknown> {
  const value: unknown = JSON.parse(text);
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Not a JSON object");
  return value as Record<string, unknown>;
}

/**
 * Split and parse a compact JWS. Verifies NOTHING: use it to read `exp` from
 * your own session, never to trust a token you were handed.
 */
export function decodeJwt(token: string): DecodedJwt {
  if (typeof token !== "string" || token.length === 0 || token.length > MAX_TOKEN_LENGTH) {
    throw new TypeError("Malformed token");
  }
  const parts = token.split(".");
  if (parts.length !== 3) throw new TypeError("Malformed token");
  const [h, p, s] = parts as [string, string, string];
  return {
    header: parseJsonObject(base64UrlToString(h)) as JwtHeader,
    claims: parseJsonObject(base64UrlToString(p)) as JwtClaims,
    signingInput: `${h}.${p}`,
    signature: base64UrlToBytes(s),
  };
}

/** Like {@link decodeJwt}, returning `null` instead of throwing. */
export function tryDecodeClaims(token: string | null | undefined): JwtClaims | null {
  if (!token) return null;
  try {
    return decodeJwt(token).claims;
  } catch {
    return null;
  }
}
