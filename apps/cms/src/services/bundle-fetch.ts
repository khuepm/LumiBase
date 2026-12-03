/**
 * Hardened extension bundle download (#647, epic #643 M04).
 *
 * `bundleUrl` is an external URL the publisher controls, so every time the CMS
 * downloads a bundle — at publish, at install, on the official auto-install
 * reconciler, when an admin enables an extension, and when the sandbox loads
 * one — it goes through this one function:
 *
 *  - HTTPS only, port 443, no userinfo; optional host allowlist
 *    (`LUMIBASE_EXT_BUNDLE_HOSTS`) applied to the first URL AND every redirect
 *    hop.
 *  - Redirects are followed by hand (`redirect: 'manual'`), at most
 *    `maxRedirects` hops, and each hop is re-validated from scratch: an HTTPS
 *    → HTTP downgrade, an internal host or an unlisted host ends the download.
 *  - SSRF: IP literals, and every address a DNS name resolves to, must be
 *    public unicast (see `bundle-ip.ts`). On Node the registered transport
 *    (`bundle-fetch-node.ts`) re-checks the address it actually connects to,
 *    so a DNS-rebinding answer between check and connect cannot reach an
 *    internal address either.
 *  - One deadline for the whole download (all hops plus the body).
 *  - A byte cap: a declared `Content-Length` over the cap is refused before
 *    reading, and the body is read as a stream and cancelled as soon as the
 *    count passes the cap, so an oversized or endless body is never buffered.
 *    The cap counts decoded bytes, so a compression bomb is cut off as well.
 *  - `Content-Type` must be a JavaScript or `application/octet-stream` type.
 *  - Archives are refused by content (zip, gzip, tar, …). A bundle is one ES
 *    module; nothing in LumiBase extracts an archive, so path traversal,
 *    symlink entries and zip bombs cannot arise — refusing archive bytes at
 *    the door keeps it that way.
 *
 * Every refusal is a {@link BundleFetchError} with a stable `code` and the
 * HTTP status the API answers with. Runtime-neutral: the default transport is
 * `globalThis.fetch` (Workers, tests); the Node entry registers a pinned
 * transport with {@link setBundleTransport}.
 */

import { defaultHostnameResolver, type HostnameResolver } from './ssrf-guard';
import { isIpLiteralHost, isPublicIpAddress } from './bundle-ip';

export type BundleFetchErrorCode =
  | 'BUNDLE_URL_INVALID'
  | 'BUNDLE_URL_NOT_HTTPS'
  | 'BUNDLE_HOST_NOT_ALLOWED'
  | 'BUNDLE_SSRF_BLOCKED'
  | 'BUNDLE_TOO_MANY_REDIRECTS'
  | 'BUNDLE_UNREACHABLE'
  | 'BUNDLE_UPSTREAM_STATUS'
  | 'BUNDLE_TIMEOUT'
  | 'BUNDLE_TOO_LARGE'
  | 'BUNDLE_CONTENT_TYPE'
  | 'BUNDLE_CONTENT_ENCODING'
  | 'BUNDLE_ARCHIVE_REFUSED';

/** HTTP status an API answers with for each refusal. */
export const BUNDLE_FETCH_HTTP_STATUS: Record<BundleFetchErrorCode, 400 | 413 | 415 | 502 | 504> = {
  BUNDLE_URL_INVALID: 400,
  BUNDLE_URL_NOT_HTTPS: 400,
  BUNDLE_HOST_NOT_ALLOWED: 400,
  BUNDLE_SSRF_BLOCKED: 400,
  BUNDLE_TOO_MANY_REDIRECTS: 502,
  BUNDLE_UNREACHABLE: 502,
  BUNDLE_UPSTREAM_STATUS: 502,
  BUNDLE_TIMEOUT: 504,
  BUNDLE_TOO_LARGE: 413,
  BUNDLE_CONTENT_TYPE: 415,
  BUNDLE_CONTENT_ENCODING: 415,
  BUNDLE_ARCHIVE_REFUSED: 415,
};

export class BundleFetchError extends Error {
  readonly status: 400 | 413 | 415 | 502 | 504;
  constructor(readonly code: BundleFetchErrorCode, message: string) {
    super(message);
    this.name = 'BundleFetchError';
    this.status = BUNDLE_FETCH_HTTP_STATUS[code];
  }
}

export interface BundleFetchPolicy {
  /** Host patterns (`host` or `*.suffix`); `null` = any public host. */
  allowedHosts: string[] | null;
  maxBytes: number;
  timeoutMs: number;
  maxRedirects: number;
}

export const DEFAULT_BUNDLE_MAX_BYTES = 5 * 1024 * 1024;
/** Ceiling an operator cannot raise `LUMIBASE_EXT_BUNDLE_MAX_BYTES` past. */
export const HARD_BUNDLE_MAX_BYTES = 25 * 1024 * 1024;
export const DEFAULT_BUNDLE_TIMEOUT_MS = 10_000;
export const HARD_BUNDLE_TIMEOUT_MS = 60_000;
export const DEFAULT_BUNDLE_MAX_REDIRECTS = 3;

export const ALLOWED_BUNDLE_CONTENT_TYPES = new Set([
  'application/javascript',
  'text/javascript',
  'application/octet-stream',
]);

/** The env subset the policy reads (a superset of `Bindings` works). */
export interface BundleFetchEnv {
  LUMIBASE_EXT_BUNDLE_HOSTS?: string;
  LUMIBASE_EXT_BUNDLE_MAX_BYTES?: string;
  LUMIBASE_EXT_BUNDLE_TIMEOUT_MS?: string;
}

function positiveInt(raw: string | undefined, fallback: number, ceiling: number): number {
  if (raw === undefined || raw.trim() === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return fallback;
  return Math.min(n, ceiling);
}

export function bundleFetchPolicyFromEnv(env: BundleFetchEnv | undefined): BundleFetchPolicy {
  const hosts = (env?.LUMIBASE_EXT_BUNDLE_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
  return {
    allowedHosts: hosts.length > 0 ? hosts : null,
    maxBytes: positiveInt(env?.LUMIBASE_EXT_BUNDLE_MAX_BYTES, DEFAULT_BUNDLE_MAX_BYTES, HARD_BUNDLE_MAX_BYTES),
    timeoutMs: positiveInt(env?.LUMIBASE_EXT_BUNDLE_TIMEOUT_MS, DEFAULT_BUNDLE_TIMEOUT_MS, HARD_BUNDLE_TIMEOUT_MS),
    maxRedirects: DEFAULT_BUNDLE_MAX_REDIRECTS,
  };
}

/** `host` matches `pattern` (`example.com` exactly, `*.example.com` any subdomain of it). */
export function hostMatches(host: string, pattern: string): boolean {
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern;
}

/**
 * One HTTP exchange, never following redirects. Must honour `signal`. A
 * transport may throw a {@link BundleFetchError} itself (the Node transport
 * does, for a refused connect address or an encoded body).
 */
export type BundleTransport = (
  url: URL,
  init: { signal: AbortSignal; headers: Record<string, string> },
) => Promise<Response>;

const fetchTransport: BundleTransport = (url, init) =>
  // Looked up at call time so a runtime (or a test) can replace it.
  globalThis.fetch(url.toString(), { method: 'GET', redirect: 'manual', signal: init.signal, headers: init.headers });

let registeredTransport: BundleTransport | null = null;

/** Register the runtime's transport (the Node entry pins connect addresses). `null` restores `fetch`. */
export function setBundleTransport(transport: BundleTransport | null): void {
  registeredTransport = transport;
}

export interface FetchBundleOptions {
  policy?: BundleFetchPolicy;
  transport?: BundleTransport;
  /** DNS resolver for the pre-connect check; `null` skips it. Default: Node `dns` (none on Workers). */
  resolve?: HostnameResolver | null;
}

export interface FetchedBundle {
  bytes: Uint8Array;
  finalUrl: string;
  redirects: number;
}

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal', 'metadata', 'instance-data']);
const BLOCKED_SUFFIXES = ['.localhost', '.local', '.internal', '.home.arpa', '.localdomain'];

function normaliseHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[/, '').replace(/\]$/, '').replace(/\.$/, '');
}

/** Static checks on one hop's URL. Returns the parsed URL or throws. */
export function checkBundleUrl(raw: string | URL, policy: BundleFetchPolicy): URL {
  let url: URL;
  try {
    url = typeof raw === 'string' ? new URL(raw) : raw;
  } catch {
    throw new BundleFetchError('BUNDLE_URL_INVALID', 'Bundle URL is not a valid URL.');
  }
  if (url.protocol !== 'https:') {
    throw new BundleFetchError('BUNDLE_URL_NOT_HTTPS', `Bundle URL must use https (got ${url.protocol.replace(':', '')}).`);
  }
  if (url.username || url.password) {
    throw new BundleFetchError('BUNDLE_URL_INVALID', 'Bundle URL must not embed credentials.');
  }
  if (url.port !== '' && url.port !== '443') {
    throw new BundleFetchError('BUNDLE_URL_INVALID', 'Bundle URL must use the default https port.');
  }
  const host = normaliseHost(url.hostname);
  if (!host) throw new BundleFetchError('BUNDLE_URL_INVALID', 'Bundle URL has no host.');

  if (isIpLiteralHost(host)) {
    if (!isPublicIpAddress(host)) {
      throw new BundleFetchError('BUNDLE_SSRF_BLOCKED', 'Bundle URL points at a private, loopback, link-local or reserved address.');
    }
  } else if (
    BLOCKED_HOSTNAMES.has(host) ||
    BLOCKED_SUFFIXES.some((s) => host.endsWith(s)) ||
    !host.includes('.') ||
    // Numeric-looking names (`0x7f.1`, `2130706433`) are IPv4 in disguise;
    // WHATWG URL normalises most, refuse whatever is left.
    /^[0-9.x]+$/i.test(host)
  ) {
    throw new BundleFetchError('BUNDLE_SSRF_BLOCKED', `Bundle host "${host}" is an internal name.`);
  }

  if (policy.allowedHosts && !policy.allowedHosts.some((p) => hostMatches(host, p))) {
    throw new BundleFetchError('BUNDLE_HOST_NOT_ALLOWED', `Bundle host "${host}" is not in LUMIBASE_EXT_BUNDLE_HOSTS.`);
  }
  return url;
}

async function checkResolvedAddresses(url: URL, resolve: HostnameResolver | null): Promise<void> {
  const host = normaliseHost(url.hostname);
  if (!resolve || isIpLiteralHost(host)) return;
  let ips: string[];
  try {
    ips = await resolve(host);
  } catch {
    // A name that does not resolve now cannot be connected to either: the
    // transport fails with BUNDLE_UNREACHABLE. Not resolving is never a pass
    // on its own — on Node the pinned transport re-checks at connect.
    return;
  }
  // Empty = no resolver in this runtime (Workers). The Workers fetch has no
  // route to the operator's private network; Node always resolves.
  for (const ip of ips) {
    if (!isPublicIpAddress(ip)) {
      throw new BundleFetchError('BUNDLE_SSRF_BLOCKED', `Bundle host "${host}" resolves to a non-public address.`);
    }
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

function mediaType(header: string | null): string | null {
  if (!header) return null;
  return header.split(';')[0]!.trim().toLowerCase() || null;
}

/** Leading magic bytes of archive / compressed formats a bundle must never be. */
export function detectArchive(bytes: Uint8Array): string | null {
  const at = (i: number) => bytes[i] ?? -1;
  if (at(0) === 0x50 && at(1) === 0x4b && (at(2) === 0x03 || at(2) === 0x05 || at(2) === 0x07)) return 'zip';
  if (at(0) === 0x1f && at(1) === 0x8b) return 'gzip';
  if (at(0) === 0x42 && at(1) === 0x5a && at(2) === 0x68) return 'bzip2';
  if (at(0) === 0xfd && at(1) === 0x37 && at(2) === 0x7a && at(3) === 0x58 && at(4) === 0x5a && at(5) === 0x00) return 'xz';
  if (at(0) === 0x28 && at(1) === 0xb5 && at(2) === 0x2f && at(3) === 0xfd) return 'zstd';
  if (at(0) === 0x37 && at(1) === 0x7a && at(2) === 0xbc && at(3) === 0xaf && at(4) === 0x27 && at(5) === 0x1c) return '7z';
  if (at(0) === 0x52 && at(1) === 0x61 && at(2) === 0x72 && at(3) === 0x21) return 'rar';
  // POSIX tar: "ustar" at offset 257.
  if (at(257) === 0x75 && at(258) === 0x73 && at(259) === 0x74 && at(260) === 0x61 && at(261) === 0x72) return 'tar';
  return null;
}

function cancelQuietly(res: Response): void {
  try {
    void res.body?.cancel().catch(() => undefined);
  } catch {
    /* already consumed or locked */
  }
}

/**
 * Download a bundle under {@link BundleFetchPolicy}. Throws
 * {@link BundleFetchError}; never returns partial bytes.
 */
export async function fetchBundle(rawUrl: string, opts: FetchBundleOptions = {}): Promise<FetchedBundle> {
  const policy = opts.policy ?? bundleFetchPolicyFromEnv(undefined);
  const transport = opts.transport ?? registeredTransport ?? fetchTransport;
  const resolve = opts.resolve === undefined ? defaultHostnameResolver : opts.resolve;

  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new BundleFetchError('BUNDLE_TIMEOUT', `Bundle download did not finish within ${policy.timeoutMs} ms.`));
    }, policy.timeoutMs);
  });
  // Every await below races the one deadline, so a transport or a body stream
  // that ignores the abort signal still cannot hold the request open.
  const race = <T>(p: Promise<T>): Promise<T> => Promise.race([p, deadline]);
  deadline.catch(() => undefined);

  try {
    let url = checkBundleUrl(rawUrl, policy);
    let redirects = 0;
    for (;;) {
      await race(checkResolvedAddresses(url, resolve));

      let res: Response;
      try {
        res = await race(
          transport(url, {
            signal: controller.signal,
            headers: {
              accept: 'application/javascript, text/javascript, application/octet-stream;q=0.9',
              'accept-encoding': 'identity',
            },
          }),
        );
      } catch (err) {
        if (err instanceof BundleFetchError) throw err;
        throw new BundleFetchError('BUNDLE_UNREACHABLE', `Bundle host "${url.hostname}" could not be reached.`);
      }

      if (REDIRECT_STATUSES.has(res.status)) {
        cancelQuietly(res);
        const location = res.headers.get('location');
        if (!location) throw new BundleFetchError('BUNDLE_UPSTREAM_STATUS', `Bundle host answered ${res.status} without a Location.`);
        redirects += 1;
        if (redirects > policy.maxRedirects) {
          throw new BundleFetchError('BUNDLE_TOO_MANY_REDIRECTS', `Bundle URL redirected more than ${policy.maxRedirects} times.`);
        }
        let next: URL;
        try {
          next = new URL(location, url);
        } catch {
          throw new BundleFetchError('BUNDLE_URL_INVALID', 'Bundle redirect Location is not a valid URL.');
        }
        url = checkBundleUrl(next, policy);
        continue;
      }
      // `redirect: 'manual'` must hand redirects back; a transport that
      // followed one itself skipped the per-hop checks above.
      if (res.redirected || res.type === 'opaqueredirect') {
        cancelQuietly(res);
        throw new BundleFetchError('BUNDLE_SSRF_BLOCKED', 'Bundle transport followed a redirect without per-hop checks.');
      }
      if (res.status < 200 || res.status > 299) {
        cancelQuietly(res);
        throw new BundleFetchError('BUNDLE_UPSTREAM_STATUS', `Bundle host answered HTTP ${res.status}.`);
      }

      const type = mediaType(res.headers.get('content-type'));
      if (!type || !ALLOWED_BUNDLE_CONTENT_TYPES.has(type)) {
        cancelQuietly(res);
        throw new BundleFetchError(
          'BUNDLE_CONTENT_TYPE',
          `Bundle Content-Type must be application/javascript, text/javascript or application/octet-stream (got ${type ?? 'none'}).`,
        );
      }

      const declared = res.headers.get('content-length');
      if (declared !== null && /^\d+$/.test(declared.trim()) && Number(declared) > policy.maxBytes) {
        cancelQuietly(res);
        throw new BundleFetchError('BUNDLE_TOO_LARGE', `Bundle is larger than ${policy.maxBytes} bytes.`);
      }

      const bytes = await readCapped(res, policy.maxBytes, race);
      const archive = detectArchive(bytes);
      if (archive) {
        throw new BundleFetchError('BUNDLE_ARCHIVE_REFUSED', `Bundle is a ${archive} archive; a bundle must be a single JavaScript module.`);
      }
      return { bytes, finalUrl: url.toString(), redirects };
    }
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}

async function readCapped(
  res: Response,
  maxBytes: number,
  race: <T>(p: Promise<T>) => Promise<T>,
): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await race(reader.read());
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        throw new BundleFetchError('BUNDLE_TOO_LARGE', `Bundle is larger than ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } catch (err) {
    void reader.cancel().catch(() => undefined);
    if (err instanceof BundleFetchError) throw err;
    throw new BundleFetchError('BUNDLE_UNREACHABLE', 'Bundle download was interrupted.');
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}
