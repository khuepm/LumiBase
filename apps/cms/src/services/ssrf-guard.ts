import { isPrivateOrLoopback } from '../modules/anomaly/private-ip';

const DEFAULT_BLOCKED_HOSTS = new Set([
  'localhost',
  'metadata.google.internal',
]);

const DEFAULT_BLOCKED_IPS = new Set([
  '169.254.169.254',
  '100.100.100.200',
]);

const ALLOWED_PROTOCOLS = new Set(['http:', 'https:']);

function parseV4(ip: string): number[] | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const octets = parts.map((part) => (/^\d{1,3}$/.test(part) ? Number(part) : NaN));
  return octets.every((o) => Number.isInteger(o) && o >= 0 && o <= 255) ? octets : null;
}

/** Expands an IPv6 literal into its eight 16-bit groups, or null when it is not one. */
function parseV6(ip: string): number[] | null {
  let text = ip.toLowerCase();
  const zone = text.indexOf('%');
  if (zone >= 0) text = text.slice(0, zone);
  // A trailing dotted IPv4 (`::ffff:1.2.3.4`) is two groups.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const v4 = parseV4(tail);
    if (!v4) return null;
    text = `${text.slice(0, lastColon + 1)}${((v4[0]! << 8) | v4[1]!).toString(16)}:${((v4[2]! << 8) | v4[3]!).toString(16)}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const missing = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : missing < 1) return null;
  const groups = [...head, ...Array<string>(halves.length === 2 ? missing : 0).fill('0'), ...rest];
  const values = groups.map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
  return values.length === 8 && values.every((v) => Number.isInteger(v)) ? values : null;
}

/** IPv4 ranges never reachable as a public service, beyond the private/loopback/link-local set. */
function isReservedV4(octets: number[]): boolean {
  const [a, b] = octets as [number, number, number, number];
  return (
    a === 0 // 0.0.0.0/8 "this network" (0.0.0.1 reaches the local host on Linux)
    || (a === 100 && b >= 64 && b <= 127) // 100.64.0.0/10 carrier-grade NAT
    || (a === 192 && b === 0 && octets[2] === 0) // 192.0.0.0/24 IETF protocol assignments
    || (a === 198 && (b === 18 || b === 19)) // 198.18.0.0/15 benchmarking
    || a >= 224 // multicast and reserved (224.0.0.0/3)
  );
}

/**
 * Whether an address literal must never be an outbound target. Unwraps IPv6
 * forms that carry an IPv4 address — IPv4-mapped `::ffff:a.b.c.d` (which the
 * URL parser rewrites to `::ffff:a9fe:a9fe`), IPv4-compatible `::a.b.c.d`,
 * SIIT `::ffff:0:a.b.c.d` and NAT64 `64:ff9b::/96` — and checks the IPv4 inside,
 * so `[::ffff:169.254.169.254]` cannot reach the metadata service.
 */
export function isBlockedOutboundAddress(ip: string, blockedIps: ReadonlySet<string> = DEFAULT_BLOCKED_IPS): boolean {
  const literal = normalizeHostname(ip);
  if (blockedIps.has(literal)) return true;
  const v4 = parseV4(literal);
  if (v4) return isPrivateOrLoopback(literal) || isReservedV4(v4);
  if (!literal.includes(':')) return false;
  const groups = parseV6(literal);
  // Not a parseable IPv6 literal: refuse rather than guess.
  if (!groups) return true;
  const zeroTo = (n: number) => groups.slice(0, n).every((g) => g === 0);
  const embedded =
    (zeroTo(5) && groups[5] === 0xffff) // ::ffff:a.b.c.d
    || (zeroTo(4) && groups[4] === 0xffff && groups[5] === 0) // ::ffff:0:a.b.c.d
    || (zeroTo(6) && !(groups[6] === 0 && groups[7]! <= 1)) // ::a.b.c.d (not :: or ::1)
    || (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0)); // 64:ff9b::/96
  if (embedded) {
    const inner = `${groups[6]! >> 8}.${groups[6]! & 0xff}.${groups[7]! >> 8}.${groups[7]! & 0xff}`;
    return isBlockedOutboundAddress(inner, blockedIps);
  }
  if (groups.every((g) => g === 0) || (zeroTo(7) && groups[7] === 1)) return true; // :: and ::1
  const first = groups[0]!;
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true; // link-local, site-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/**
 * Resolve a hostname to its IP address literals. Injectable so the SSRF guard
 * stays runtime-agnostic: on Node a `node:dns` resolver is wired in by default,
 * on Workers (where no DNS module exists) resolution is simply skipped.
 */
export type HostnameResolver = (hostname: string) => Promise<string[]>;

export interface OutboundUrlGuardOptions {
  allowPrivateNetwork?: boolean;
  allowLocalhost?: boolean;
  blockedHosts?: Iterable<string>;
  blockedIps?: Iterable<string>;
  /**
   * DNS resolver used to defeat DNS-rebinding: a public hostname that resolves
   * to a private/metadata IP. When omitted, {@link defaultHostnameResolver} is
   * used (Node only). Pass `null` to disable resolution entirely.
   */
  resolve?: HostnameResolver | null;
  /**
   * When `true`, a hostname whose DNS resolution fails (or cannot run because no
   * resolver is available) is REJECTED rather than allowed through on the
   * literal-string check alone. Defaults to `false` (best-effort: the sync
   * checks still apply, resolution only adds protection when it succeeds).
   */
  requireDnsResolution?: boolean;
}

export interface OutboundUrlGuardResult {
  allowed: boolean;
  url?: URL;
  reason?: string;
  /** IPs the hostname resolved to, when DNS resolution ran. */
  resolvedIps?: string[];
}

/**
 * Synchronous, literal-string validation of a user-supplied outbound URL. This
 * blocks classic SSRF targets by inspecting the URL as written: localhost,
 * RFC1918/link-local IP literals, cloud metadata endpoints, userinfo tricks,
 * and unsupported protocols.
 *
 * It CANNOT catch a public hostname that resolves to a private IP
 * (DNS-rebinding). For that, use {@link resolveAndValidateOutboundUrl} or
 * {@link guardedFetch}, which additionally resolve DNS and re-check every
 * resolved IP.
 */
export function validateOutboundUrl(raw: string, options: OutboundUrlGuardOptions = {}): OutboundUrlGuardResult {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return { allowed: false, reason: 'URL is invalid.' };
  }

  if (!ALLOWED_PROTOCOLS.has(url.protocol)) {
    return { allowed: false, reason: 'Only http and https URLs are allowed.' };
  }

  if (url.username || url.password) {
    return { allowed: false, reason: 'URLs with embedded credentials are not allowed.' };
  }

  const hostname = normalizeHostname(url.hostname);
  if (!hostname) return { allowed: false, reason: 'URL host is required.' };

  const blockedHosts = normalizeSet(options.blockedHosts ?? DEFAULT_BLOCKED_HOSTS);
  if (!options.allowLocalhost && (hostname === 'localhost' || hostname.endsWith('.localhost'))) {
    return { allowed: false, reason: 'Localhost targets are not allowed.' };
  }
  if (blockedHosts.has(hostname)) {
    return { allowed: false, reason: 'Host is explicitly blocked.' };
  }

  const blockedIps = normalizeSet(options.blockedIps ?? DEFAULT_BLOCKED_IPS);
  if (blockedIps.has(hostname)) {
    return { allowed: false, reason: 'IP address is explicitly blocked.' };
  }

  if (!options.allowPrivateNetwork && (isPrivateOrLoopback(hostname) || isBlockedOutboundAddress(hostname, blockedIps))) {
    return { allowed: false, reason: 'Private, loopback, link-local, and metadata IPs are not allowed.' };
  }

  return { allowed: true, url };
}

/**
 * Full outbound-URL validation: the synchronous checks above PLUS DNS
 * resolution of the hostname, re-checking each resolved IP against the blocked
 * IP set and the private/loopback/link-local/metadata ranges.
 *
 * This closes the DNS-rebinding gap where `evil.example.com` (a public name)
 * points at `169.254.169.254` or `10.0.0.5`.
 */
export async function resolveAndValidateOutboundUrl(
  raw: string,
  options: OutboundUrlGuardOptions = {},
): Promise<OutboundUrlGuardResult> {
  const base = validateOutboundUrl(raw, options);
  if (!base.allowed || !base.url) return base;

  // Internal control-plane calls opt out of private-network blocking; there is
  // nothing to re-check by resolving.
  if (options.allowPrivateNetwork) return base;

  const hostname = normalizeHostname(base.url.hostname);

  // Already an IP literal — the sync check has fully vetted it, DNS adds nothing.
  if (isIpLiteral(hostname)) return base;

  const resolver = options.resolve === undefined ? defaultHostnameResolver : options.resolve;
  if (!resolver) {
    // No resolver available (e.g. Workers). Honour fail-closed if requested.
    if (options.requireDnsResolution) {
      return { allowed: false, reason: 'DNS resolution is required but unavailable in this runtime.' };
    }
    return base;
  }

  let ips: string[];
  try {
    ips = await resolver(hostname);
  } catch {
    if (options.requireDnsResolution) {
      return { allowed: false, reason: 'Hostname could not be resolved.' };
    }
    return base; // best-effort: keep the sync verdict
  }

  if (ips.length === 0) {
    if (options.requireDnsResolution) {
      return { allowed: false, reason: 'Hostname resolved to no addresses.' };
    }
    return base;
  }

  const blockedIps = normalizeSet(options.blockedIps ?? DEFAULT_BLOCKED_IPS);
  for (const ip of ips) {
    const normalized = normalizeHostname(ip);
    if (blockedIps.has(normalized)) {
      return { allowed: false, reason: 'Hostname resolves to a blocked IP address.', resolvedIps: ips };
    }
    if (isPrivateOrLoopback(normalized) || isBlockedOutboundAddress(normalized, blockedIps)) {
      return {
        allowed: false,
        reason: 'Hostname resolves to a private, loopback, link-local, or metadata IP.',
        resolvedIps: ips,
      };
    }
  }

  return { ...base, resolvedIps: ips };
}

export async function guardedFetch(
  input: string,
  init?: RequestInit,
  options?: OutboundUrlGuardOptions,
): Promise<Response> {
  const result = await resolveAndValidateOutboundUrl(input, options ?? {});
  if (!result.allowed || !result.url) {
    throw new Error(result.reason ?? 'Outbound URL is not allowed.');
  }
  return fetch(result.url, init);
}

/**
 * Node `dns` resolver, loaded lazily so the module bundles cleanly for the
 * Cloudflare Workers build (no static `node:dns` import). Returns `null` when
 * DNS is unavailable (non-Node runtimes), which callers treat as "skip".
 */
let cachedResolver: HostnameResolver | null | undefined;
export const defaultHostnameResolver: HostnameResolver = async (hostname) => {
  if (cachedResolver === undefined) {
    cachedResolver = await loadNodeResolver();
  }
  if (!cachedResolver) return [];
  return cachedResolver(hostname);
};

async function loadNodeResolver(): Promise<HostnameResolver | null> {
  const isNode = typeof process !== 'undefined' && Boolean(process.versions?.node);
  if (!isNode) return null;
  try {
    // Variable specifier keeps bundlers from statically pulling in node:dns.
    const mod = 'node:dns/promises';
    const dns = (await import(/* @vite-ignore */ mod)) as typeof import('node:dns/promises');
    return async (hostname: string) => {
      const records = await dns.lookup(hostname, { all: true });
      return records.map((r) => r.address);
    };
  } catch {
    return null;
  }
}

function isIpLiteral(hostname: string): boolean {
  // IPv6 literals contain a colon; IPv4 literals are four dotted decimal octets.
  if (hostname.includes(':')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

function normalizeSet(values: Iterable<string>): Set<string> {
  return new Set([...values].map(normalizeHostname).filter(Boolean));
}

function normalizeHostname(value: string): string {
  return value.trim().replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
}
