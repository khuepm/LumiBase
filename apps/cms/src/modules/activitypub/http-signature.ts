/**
 * HTTP Signatures as the Fediverse uses them (draft-cavage-http-signatures-12,
 * RSA-SHA256 / `rsa-sha256`), with the `Digest` header (RFC 3230, SHA-256)
 * for bodies. Web Crypto only, so it runs on Workers and Node alike.
 *
 * Mastodon signs and expects `(request-target) host date` plus `digest` on
 * POST; inbound requests here must cover the same headers, carry a `Date`
 * within {@link MAX_CLOCK_SKEW_MS}, and a body whose digest matches.
 */

const ALGO = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' } as const;
export const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
const REQUIRED_POST = ['(request-target)', 'host', 'date', 'digest'];
const REQUIRED_GET = ['(request-target)', 'host', 'date'];

const enc = new TextEncoder();

function toBase64(bytes: ArrayBuffer | Uint8Array): string {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  let s = '';
  for (let i = 0; i < view.length; i += 0x8000) s += String.fromCharCode(...view.subarray(i, i + 0x8000));
  return btoa(s);
}

function fromBase64(value: string): Uint8Array<ArrayBuffer> | null {
  try {
    const bin = atob(value);
    const out = new Uint8Array(new ArrayBuffer(bin.length));
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

function pemBody(pem: string): Uint8Array<ArrayBuffer> | null {
  const b64 = pem.replace(/-----(BEGIN|END) [A-Z ]+-----/g, '').replace(/\s+/g, '');
  return fromBase64(b64);
}

function toPem(label: string, der: ArrayBuffer): string {
  const b64 = toBase64(der).match(/.{1,64}/g)!.join('\n');
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`;
}

/** A new RSA-2048 key pair as PEM (`PUBLIC KEY` SPKI, `PRIVATE KEY` PKCS#8). */
export async function generateActorKeyPair(): Promise<{ publicKeyPem: string; privateKeyPem: string }> {
  const pair = (await crypto.subtle.generateKey(
    { ...ALGO, modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) },
    true,
    ['sign', 'verify'],
  )) as CryptoKeyPair;
  return {
    publicKeyPem: toPem('PUBLIC KEY', (await crypto.subtle.exportKey('spki', pair.publicKey)) as ArrayBuffer),
    privateKeyPem: toPem('PRIVATE KEY', (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer),
  };
}

export async function digestHeader(body: string): Promise<string> {
  return `SHA-256=${toBase64(await crypto.subtle.digest('SHA-256', enc.encode(body)))}`;
}

function signingString(headers: readonly string[], values: { method: string; path: string; get: (name: string) => string | null }): string | null {
  const lines: string[] = [];
  for (const name of headers) {
    if (name === '(request-target)') {
      lines.push(`(request-target): ${values.method.toLowerCase()} ${values.path}`);
      continue;
    }
    const value = values.get(name);
    if (value === null) return null;
    lines.push(`${name}: ${value.trim()}`);
  }
  return lines.join('\n');
}

/** Headers to send with a signed request (`Host`, `Date`, `Digest` for a body, `Signature`). */
export async function signRequest(input: {
  method: 'GET' | 'POST';
  url: string;
  body?: string;
  keyId: string;
  privateKeyPem: string;
  date?: Date;
}): Promise<Record<string, string>> {
  const url = new URL(input.url);
  const headers: Record<string, string> = {
    host: url.host,
    date: (input.date ?? new Date()).toUTCString(),
  };
  if (input.body !== undefined) headers.digest = await digestHeader(input.body);
  const names = input.body !== undefined ? REQUIRED_POST : REQUIRED_GET;
  const text = signingString(names, { method: input.method, path: url.pathname + url.search, get: (n) => headers[n] ?? null })!;
  const der = pemBody(input.privateKeyPem);
  if (!der) throw new Error('Invalid private key.');
  const key = await crypto.subtle.importKey('pkcs8', der, ALGO, false, ['sign']);
  const signature = toBase64(await crypto.subtle.sign(ALGO, key, enc.encode(text)));
  headers.signature = `keyId="${input.keyId}",algorithm="rsa-sha256",headers="${names.join(' ')}",signature="${signature}"`;
  return headers;
}

export interface ParsedSignature {
  keyId: string;
  algorithm: string | null;
  headers: string[];
  signature: string;
}

export function parseSignatureHeader(raw: string | null | undefined): ParsedSignature | null {
  if (!raw || raw.length > 4096) return null;
  const fields: Record<string, string> = {};
  for (const m of raw.matchAll(/([a-zA-Z]+)="([^"]*)"/g)) fields[m[1]!.toLowerCase()] = m[2]!;
  if (!fields.keyid || !fields.signature) return null;
  return {
    keyId: fields.keyid,
    algorithm: fields.algorithm ?? null,
    headers: (fields.headers ?? 'date').toLowerCase().split(/\s+/).filter(Boolean),
    signature: fields.signature,
  };
}

export type VerifyFailure =
  | 'NO_SIGNATURE'
  | 'HEADERS_NOT_COVERED'
  | 'STALE_DATE'
  | 'BAD_DIGEST'
  | 'BAD_SIGNATURE'
  | 'UNSUPPORTED_ALGORITHM'
  | 'BAD_KEY_ID';

const MAX_KEY_ID_LENGTH = 2048;

/** A keyId we are willing to dereference: an absolute https URL with a host and no credentials. */
export function isFetchableKeyId(keyId: string): boolean {
  if (keyId.length > MAX_KEY_ID_LENGTH || !keyId.startsWith('https://')) return false;
  try {
    const u = new URL(keyId);
    return u.protocol === 'https:' && u.hostname.length > 0 && !u.username && !u.password;
  } catch {
    return false;
  }
}

/**
 * Every check of an inbound signed request that needs no key: signature
 * header present and well-formed, supported algorithm, required headers
 * covered, `Date` inside the window, `Digest` matching the body, a fetchable
 * keyId. Run BEFORE the signer's key is fetched — fetching is the expensive,
 * outward-facing step, so a request that fails here costs no network.
 */
export async function precheckRequest(input: {
  method: string;
  getHeader: (name: string) => string | null;
  body: string | null;
  now?: number;
}): Promise<{ ok: true; signature: ParsedSignature } | { ok: false; reason: VerifyFailure }> {
  const parsed = parseSignatureHeader(input.getHeader('signature'));
  if (!parsed) return { ok: false, reason: 'NO_SIGNATURE' };
  if (parsed.algorithm && !['rsa-sha256', 'hs2019'].includes(parsed.algorithm.toLowerCase())) {
    return { ok: false, reason: 'UNSUPPORTED_ALGORITHM' };
  }
  const required = input.method.toUpperCase() === 'POST' ? REQUIRED_POST : REQUIRED_GET;
  if (required.some((h) => !parsed.headers.includes(h))) return { ok: false, reason: 'HEADERS_NOT_COVERED' };
  const date = Date.parse(input.getHeader('date') ?? '');
  if (!Number.isFinite(date) || Math.abs((input.now ?? Date.now()) - date) > MAX_CLOCK_SKEW_MS) return { ok: false, reason: 'STALE_DATE' };
  if (input.body !== null) {
    if ((input.getHeader('digest') ?? '') !== (await digestHeader(input.body))) return { ok: false, reason: 'BAD_DIGEST' };
  }
  if (!isFetchableKeyId(parsed.keyId)) return { ok: false, reason: 'BAD_KEY_ID' };
  return { ok: true, signature: parsed };
}

/**
 * Verify an inbound request against the sender's public key. `getHeader` reads
 * the request's headers; `body` is the raw body text exactly as received.
 */
export async function verifyRequest(input: {
  method: string;
  path: string;
  getHeader: (name: string) => string | null;
  body: string | null;
  publicKeyPem: string;
  now?: number;
}): Promise<{ ok: true } | { ok: false; reason: VerifyFailure }> {
  const pre = await precheckRequest(input);
  if (!pre.ok) return pre;
  const parsed = pre.signature;
  const text = signingString(parsed.headers, { method: input.method, path: input.path, get: input.getHeader });
  const der = pemBody(input.publicKeyPem);
  const signature = fromBase64(parsed.signature);
  if (!text || !der || !signature) return { ok: false, reason: 'BAD_SIGNATURE' };
  try {
    const key = await crypto.subtle.importKey('spki', der, ALGO, false, ['verify']);
    return (await crypto.subtle.verify(ALGO, key, signature, enc.encode(text))) ? { ok: true } : { ok: false, reason: 'BAD_SIGNATURE' };
  } catch {
    return { ok: false, reason: 'BAD_SIGNATURE' };
  }
}
