/**
 * Trusted client-IP forwarding (#1250, item 15).
 *
 * A login page or identity gateway in front of the end-user auth API calls the
 * CMS from its own address, so every per-IP brake (login `IP_BLOCKED`,
 * register, forgot-password, OTP, magic link, MFA, passkeys) would key on that
 * one address: one abusive visitor would block every end user. A caller the
 * CMS can authenticate may therefore say which end-user address it is calling
 * for. From anyone else the claim is ignored — a header alone is never trusted.
 *
 * Two ways to be that caller, both resolved before the audit context reads the
 * IP, so `extractClientIp`, `c.get('ip')` and every brake built on them see
 * the end user's address:
 *
 *   1. **In process.** Code that wraps the CMS (`@lumibase/cms/identity`)
 *      calls {@link forwardClientIp} on the `Request` it is about to pass to
 *      the app's `fetch`. The registration lives in a module-level `WeakMap`
 *      keyed by that object, which nothing outside the process can reach.
 *
 *   2. **Signed headers.** A remote gateway that shares the secret in
 *      `LUMIBASE_CLIENT_IP_FORWARDING_SECRET` (at least 32 characters; unset
 *      = off) sends `X-LumiBase-Client-IP: <ip>` and
 *      `X-LumiBase-Client-IP-Signature: t=<unix seconds>,v1=<hex>`, where
 *      `v1` is HMAC-SHA256 over `v1\n<t>\n<METHOD>\n<path?query>\n<ip>`.
 *      The signature binds the address to this request line and is accepted
 *      for {@link FORWARDED_IP_MAX_SKEW_SECONDS} either side of now, so a
 *      captured pair cannot be moved to another route or kept for later.
 *      {@link signForwardedClientIp} builds the pair.
 *
 * A header with no, a wrong, an expired or a malformed signature — or one sent
 * while no secret is configured — changes nothing: the address is resolved
 * exactly as before (socket peer / trusted proxies / `CF-Connecting-IP`).
 * The forwarded value must itself be an IP address; it is stored canonical.
 *
 * Uses Web Crypto only, so it runs the same on Workers and Node.
 */

import type { Context, MiddlewareHandler } from 'hono';
import type { AppEnv } from '../../env';
import { canonicalIp, parseIpToBytes } from './ip-extract';

function isIpAddress(value: string): boolean {
  return parseIpToBytes(value) !== null;
}

export const FORWARDED_CLIENT_IP_HEADER = 'x-lumibase-client-ip';
export const FORWARDED_CLIENT_IP_SIGNATURE_HEADER = 'x-lumibase-client-ip-signature';
export const CLIENT_IP_FORWARDING_SECRET_ENV = 'LUMIBASE_CLIENT_IP_FORWARDING_SECRET';
/** Accepted clock difference between the gateway and the CMS, either way. */
export const FORWARDED_IP_MAX_SKEW_SECONDS = 60;
/** Shortest secret accepted; a shorter one leaves forwarding off. */
export const CLIENT_IP_FORWARDING_SECRET_MIN_LENGTH = 32;

const inProcess = new WeakMap<Request, string>();

/**
 * Say, from inside the process, which end-user address `request` is made for.
 * Pass the same object to the CMS app's `fetch`. Throws when `ip` is not an IP
 * address, so a caller bug never silently pools its users on one key.
 */
export function forwardClientIp(request: Request, ip: string): Request {
  const trimmed = ip.trim();
  if (!isIpAddress(trimmed)) throw new TypeError('forwardClientIp: not an IP address');
  inProcess.set(request, canonicalIp(trimmed));
  return request;
}

/** The address registered for `request` in process, if any. */
export function inProcessForwardedIp(request: Request): string | undefined {
  return inProcess.get(request);
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function signedPayload(t: number, method: string, pathAndQuery: string, ip: string): string {
  return `v1\n${t}\n${method.toUpperCase()}\n${pathAndQuery}\n${ip}`;
}

async function hmacHex(secret: string, payload: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return hex(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(payload)));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

function pathAndQueryOf(url: string): string {
  const parsed = new URL(url);
  return `${parsed.pathname}${parsed.search}`;
}

/**
 * Headers a remote gateway adds to forward `ip` on one request. `url` is the
 * URL the CMS will see (its path and query are signed; the host is not, so a
 * gateway behind a rewriting proxy signs the path the CMS receives).
 */
export async function signForwardedClientIp(input: {
  secret: string;
  ip: string;
  method: string;
  url: string;
  /** Unix seconds; defaults to now. */
  now?: number;
}): Promise<Record<string, string>> {
  const ip = canonicalIp(input.ip);
  const t = input.now ?? Math.floor(Date.now() / 1000);
  const v1 = await hmacHex(input.secret, signedPayload(t, input.method, pathAndQueryOf(input.url), ip));
  return {
    [FORWARDED_CLIENT_IP_HEADER]: ip,
    [FORWARDED_CLIENT_IP_SIGNATURE_HEADER]: `t=${t},v1=${v1}`,
  };
}

/** Why a signed forward was not taken; never sent to the caller. */
export type ForwardRefusal = 'not_configured' | 'malformed' | 'not_an_ip' | 'expired' | 'bad_signature';

/**
 * Verify the signed headers of a request. Returns the canonical address, or
 * the reason it was ignored.
 */
export async function verifySignedForwardedIp(input: {
  secret: string | undefined;
  ip: string | undefined;
  signature: string | undefined;
  method: string;
  url: string;
  now?: number;
}): Promise<{ ok: true; ip: string } | { ok: false; reason: ForwardRefusal }> {
  const secret = input.secret ?? '';
  if (secret.length < CLIENT_IP_FORWARDING_SECRET_MIN_LENGTH) return { ok: false, reason: 'not_configured' };
  const claimed = input.ip?.trim() ?? '';
  const signature = input.signature?.trim() ?? '';
  if (!claimed || !signature) return { ok: false, reason: 'malformed' };
  if (!isIpAddress(claimed)) return { ok: false, reason: 'not_an_ip' };
  const parts = new Map<string, string>();
  for (const part of signature.split(',')) {
    const eq = part.indexOf('=');
    if (eq <= 0) return { ok: false, reason: 'malformed' };
    parts.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  const tRaw = parts.get('t') ?? '';
  const v1 = (parts.get('v1') ?? '').toLowerCase();
  if (!/^\d{1,12}$/.test(tRaw) || !/^[0-9a-f]{64}$/.test(v1)) return { ok: false, reason: 'malformed' };
  const t = Number(tRaw);
  const now = input.now ?? Math.floor(Date.now() / 1000);
  if (Math.abs(now - t) > FORWARDED_IP_MAX_SKEW_SECONDS) return { ok: false, reason: 'expired' };
  // Signed over the canonical form, whatever spelling the header used.
  const ip = canonicalIp(claimed);
  const expected = await hmacHex(secret, signedPayload(t, input.method, pathAndQueryOf(input.url), ip));
  if (!constantTimeEqual(expected, v1)) return { ok: false, reason: 'bad_signature' };
  return { ok: true, ip };
}

/** Read from the bindings, as `LUMIBASE_TRUSTED_PROXIES` is (Node merges `process.env` into them). */
function readSecret(c: Context<AppEnv>): string | undefined {
  const value = (c.env as unknown as Record<string, unknown> | undefined)?.[CLIENT_IP_FORWARDING_SECRET_ENV];
  return typeof value === 'string' ? value : undefined;
}

let warnedRefusal = false;

/**
 * Resolve a forwarded end-user address and put it on the context
 * (`forwardedClientIp`), where `extractClientIp` prefers it. Mounted before
 * the audit context. Never refuses a request: an untrusted claim is ignored.
 */
export const withForwardedClientIp = (): MiddlewareHandler<AppEnv> => async (c, next) => {
  const registered = inProcess.get(c.req.raw);
  if (registered) {
    c.set('forwardedClientIp', registered);
  } else {
    const ip = c.req.header(FORWARDED_CLIENT_IP_HEADER);
    const signature = c.req.header(FORWARDED_CLIENT_IP_SIGNATURE_HEADER);
    if (ip !== undefined || signature !== undefined) {
      const verdict = await verifySignedForwardedIp({
        secret: readSecret(c),
        ip,
        signature,
        method: c.req.method,
        url: c.req.url,
      });
      if (verdict.ok) {
        c.set('forwardedClientIp', verdict.ip);
      } else if (verdict.reason !== 'not_configured' && !warnedRefusal) {
        // Once per process: a misconfigured gateway pools its users on one key.
        warnedRefusal = true;
        console.warn(`[client-ip] forwarded client IP ignored (${verdict.reason})`);
      }
    }
  }
  await next();
};
