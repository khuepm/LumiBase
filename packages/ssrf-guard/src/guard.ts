import { isPrivateOrLoopback } from './private-ip';

/**
 * Resolves a hostname and connects to an address the guard has vetted. Only a
 * runtime that controls the connect address can implement it (Node: a DNS
 * lookup plus a pinned socket). Without one the guard applies its literal URL
 * checks only — the case on Cloudflare Workers, which has no DNS API.
 */
export interface PinnedOutboundTransport {
  /** Every address the hostname resolves to (A and AAAA). Throws when it does not resolve. */
  resolve(hostname: string): Promise<string[]>;
  /**
   * One request to `url`, connecting only to `addresses` (IP literals the
   * caller vetted, tried in order, both families allowed). Never follows a
   * redirect: a 3xx is returned as is.
   */
  fetch(url: URL, init: RequestInit, addresses: readonly string[]): Promise<Response>;
}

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
 * Cloud metadata endpoints, never an outbound target. Refused at request time
 * even when an operator allowlist names their range, so
 * `OUTBOUND_ALLOW_PRIVATE_HOSTS=169.254.0.0/16` (or `::/0`) cannot expose them,
 * and an allowlist entry naming one of them (or `metadata.google.internal`)
 * fails the start. Compared by address bytes, so every spelling of an address
 * (`fd00:ec2:0:0:0:0:0:254`, upper case, leading zeros) is the same entry; the
 * IPv4 ones are also refused inside every IPv6 form that carries an IPv4
 * address ({@link embeddedV4Candidates}).
 */
const HARD_BLOCKED_IP_LITERALS = [
  '169.254.169.254', // AWS / GCP / Azure / OpenStack instance metadata
  '169.254.170.2', // AWS ECS task metadata and credentials
  '169.254.170.23', // AWS EKS Pod Identity agent
  '168.63.129.16', // Azure wireserver (a public-range address)
  '100.100.100.200', // Alibaba Cloud metadata
  '192.0.0.192', // Oracle Cloud metadata
  'fd00:ec2::254', // AWS instance metadata over IPv6
  'fd00:ec2::23', // AWS EKS Pod Identity agent over IPv6
  'fd20:ce::254', // GCP metadata over IPv6
];
const HARD_BLOCKED_HOSTS = new Set(['metadata.google.internal']);

// ---------------------------------------------------------------------------
// Operator allowlist (OUTBOUND_ALLOW_PRIVATE_HOSTS)
// ---------------------------------------------------------------------------

interface Cidr {
  bytes: number[];
  bits: number;
}

/**
 * Private destinations an operator allows outbound calls to: exact hostnames,
 * `*.suffix` wildcards, IPs and CIDRs. Platform configuration only (an env var
 * read at startup), never a tenant setting. It lifts the private/reserved range
 * check only: cloud metadata addresses and hosts stay refused, and an entry
 * that names one fails the start ({@link parseOutboundAllowlist}).
 */
export interface OutboundAllowlist {
  hosts: ReadonlySet<string>;
  /** `*.svc.cluster.local` is stored as `.svc.cluster.local`. */
  suffixes: readonly string[];
  cidrs: readonly Cidr[];
}

export const EMPTY_OUTBOUND_ALLOWLIST: OutboundAllowlist = { hosts: new Set(), suffixes: [], cidrs: [] };

const HOSTNAME_RE = /^(?=.{1,253}$)[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?(?:\.[a-z0-9_](?:[a-z0-9_-]{0,61}[a-z0-9_])?)*$/;

/**
 * Parses `OUTBOUND_ALLOW_PRIVATE_HOSTS` (comma or whitespace separated). An
 * entry throws, so a typo fails the start instead of silently allowing nothing
 * (or everything), when it is not a hostname, `*.domain`, IP or CIDR; when it
 * can never take effect (a cloud metadata address or host, in any spelling);
 * or when it is ambiguous: a leading-zero IPv4 octet (`010.0.0.1`, which the
 * URL parser reads as octal), a leading-zero prefix length (`/08`) or an IPv6
 * zone id (`fe80::1%eth0`). A wildcard needs two labels after `*.` (`*.com` is
 * refused); there is no public-suffix list, so `*.co.uk` is accepted.
 */
export function parseOutboundAllowlist(raw: string | undefined): OutboundAllowlist {
  const entries = (raw ?? '').split(/[\s,]+/).map((e) => e.trim()).filter(Boolean);
  if (entries.length === 0) return EMPTY_OUTBOUND_ALLOWLIST;
  const hosts = new Set<string>();
  const suffixes: string[] = [];
  const cidrs: Cidr[] = [];
  for (const entry of entries) {
    const invalid = () => new Error(`OUTBOUND_ALLOW_PRIVATE_HOSTS: "${entry}" is not a hostname, *.domain, IP address or CIDR.`);
    const neverListable = () => new Error(`OUTBOUND_ALLOW_PRIVATE_HOSTS: "${entry}" is a cloud metadata endpoint, which is never allowed.`);
    // A zone id (`fe80::1%eth0`) names an interface, not an address.
    if (entry.includes('%')) throw invalid();
    const slash = entry.indexOf('/');
    const addressPart = normalizeHostname(slash >= 0 ? entry.slice(0, slash) : entry);
    const bytes = addressBytes(addressPart);
    if (bytes) {
      // `010.0.0.1` is 8.0.0.1 to the URL parser but 10.0.0.1 here; refuse.
      // Only an IPv4 tail (dotted) has octets; `fd00::0001` is a valid IPv6 group.
      const tail = addressPart.slice(addressPart.lastIndexOf(':') + 1);
      if (tail.includes('.') && tail.split('.').some((o) => /^0\d/.test(o))) throw invalid();
      const max = bytes.length * 8;
      const prefix = slash >= 0 ? entry.slice(slash + 1) : String(max);
      const bits = Number(prefix);
      if (!/^(?:0|[1-9]\d{0,2})$/.test(prefix) || bits > max) throw invalid();
      // `10.0.0.1/8` is a typo for an address or a range; refuse rather than guess.
      if (!hostBitsZero(bytes, bits)) throw invalid();
      if (bits === max && isHardBlocked(addressPart, NO_BLOCKED_IPS)) throw neverListable();
      cidrs.push({ bytes, bits });
      continue;
    }
    if (slash >= 0) throw invalid();
    const name = normalizeHostname(entry);
    if (HARD_BLOCKED_HOSTS.has(name)) throw neverListable();
    // A name whose last label is a number is an IPv4 address to the URL parser
    // (`1.2.3`, `999.1.1.1`, `0x7f.1`): valid as neither a host nor an address.
    if (/^(?:0x[0-9a-f]*|\d+)$/.test(name.slice(name.lastIndexOf('.') + 1))) throw invalid();
    if (name.startsWith('*.')) {
      // At least two labels after `*.`: `*.com` / `*.local` would open a whole
      // TLD. A two-label rule only, not a public-suffix check: `*.co.uk` passes.
      if (!HOSTNAME_RE.test(name.slice(2)) || !name.slice(2).includes('.')) throw invalid();
      suffixes.push(name.slice(1));
    } else if (HOSTNAME_RE.test(name)) {
      hosts.add(name);
    } else {
      throw invalid();
    }
  }
  return { hosts, suffixes, cidrs };
}

function hostBitsZero(bytes: readonly number[], bits: number): boolean {
  for (let bit = bits; bit < bytes.length * 8; bit++) {
    if (bytes[bit >> 3]! & (0x80 >> (bit % 8))) return false;
  }
  return true;
}

function allowsHost(allow: OutboundAllowlist, hostname: string): boolean {
  return allow.hosts.has(hostname) || allow.suffixes.some((s) => hostname.endsWith(s));
}

function allowsAddress(allow: OutboundAllowlist, literal: string): boolean {
  if (allow.cidrs.length === 0) return false;
  const bytes = addressBytes(literal);
  if (!bytes) return false;
  return allow.cidrs.some((cidr) => {
    if (cidr.bytes.length !== bytes.length) return false;
    for (let bit = 0; bit < cidr.bits; bit++) {
      const mask = 0x80 >> (bit % 8);
      if ((bytes[bit >> 3]! & mask) !== (cidr.bytes[bit >> 3]! & mask)) return false;
    }
    return true;
  });
}

/** One key per address, whatever its spelling: the bytes for an IP literal, the text otherwise. */
function addressKey(literal: string): string {
  const bytes = addressBytes(literal);
  return bytes ? `${bytes.length}:${bytes.join('.')}` : literal;
}

const HARD_BLOCKED_KEYS = new Set(HARD_BLOCKED_IP_LITERALS.map(addressKey));
const NO_BLOCKED_IPS: ReadonlySet<string> = new Set();

/** 4 bytes for an IPv4 literal, 16 for IPv6, null otherwise. */
function addressBytes(literal: string): number[] | null {
  const v4 = parseV4(literal);
  if (v4) return v4;
  if (!literal.includes(':')) return null;
  const groups = parseV6(literal);
  return groups ? groups.flatMap((g) => [g >> 8, g & 0xff]) : null;
}

// ---------------------------------------------------------------------------
// Address classification
// ---------------------------------------------------------------------------

/**
 * The IPv4 address an IPv6 form carries: IPv4-mapped `::ffff:a.b.c.d` (which
 * the URL parser rewrites to `::ffff:a9fe:a9fe`), SIIT `::ffff:0:a.b.c.d`,
 * IPv4-compatible `::a.b.c.d`, well-known NAT64 `64:ff9b::/96` and 6to4
 * `2002:AABB:CCDD::/48`.
 */
function embeddedV4(groups: number[]): string | null {
  const zeroTo = (n: number) => groups.slice(0, n).every((g) => g === 0);
  const fromGroups = (hi: number, lo: number) => `${hi >> 8}.${hi & 0xff}.${lo >> 8}.${lo & 0xff}`;
  if (
    (zeroTo(5) && groups[5] === 0xffff)
    || (zeroTo(4) && groups[4] === 0xffff && groups[5] === 0)
    || (zeroTo(6) && !(groups[6] === 0 && groups[7]! <= 1))
    || (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every((g) => g === 0))
  ) {
    return fromGroups(groups[6]!, groups[7]!);
  }
  if (groups[0] === 0x2002) return fromGroups(groups[1]!, groups[2]!);
  return null;
}

/**
 * Every IPv4 address an IPv6 form may carry, for the never-listable check:
 * {@link embeddedV4}, plus the forms {@link isNonPublic} refuses whole rather
 * than decodes (an allowlist can lift that): Teredo `2001:0::/32` (server at
 * bits 32-63, client inverted at 96-127) and local-use NAT64 `64:ff9b:1::/48`
 * in each RFC 6052 layout a prefix inside it can use (/48, /56, /64, /96).
 */
function embeddedV4Candidates(groups: number[]): string[] {
  const out: string[] = [];
  const inner = embeddedV4(groups);
  if (inner) out.push(inner);
  const b = groups.flatMap((g) => [g >> 8, g & 0xff]);
  const v4 = (bytes: number[]) => bytes.join('.');
  if (groups[0] === 0x2001 && groups[1] === 0) {
    out.push(v4(b.slice(4, 8)), v4(b.slice(12, 16).map((x) => x ^ 0xff)));
  }
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups[2] === 1) {
    out.push(
      v4([b[6]!, b[7]!, b[9]!, b[10]!]), // /48 (byte 8 is the RFC 6052 u-octet)
      v4([b[7]!, b[9]!, b[10]!, b[11]!]), // /56
      v4(b.slice(9, 13)), // /64
      v4(b.slice(12, 16)), // /96
    );
  }
  return out;
}

/** Refused whatever the allowlist says: listed IPs, cloud metadata, unparseable IPv6. */
function isHardBlocked(literal: string, blockedIps: ReadonlySet<string>): boolean {
  if (blockedIps.has(literal) || HARD_BLOCKED_KEYS.has(addressKey(literal))) return true;
  if ([...blockedIps].some((ip) => addressKey(ip) === addressKey(literal))) return true;
  if (!literal.includes(':')) return false;
  const groups = parseV6(literal);
  if (!groups) return true;
  return embeddedV4Candidates(groups).some((inner) => isHardBlocked(inner, blockedIps));
}

/** Private, loopback, link-local, reserved or special-purpose: no public service lives there. */
function isNonPublic(literal: string): boolean {
  const v4 = parseV4(literal);
  if (v4) return isPrivateOrLoopback(literal) || isReservedV4(v4);
  if (!literal.includes(':')) return false;
  const groups = parseV6(literal);
  if (!groups) return true;
  const inner = embeddedV4(groups);
  if (inner) return isNonPublic(inner);
  const zeroTo = (n: number) => groups.slice(0, n).every((g) => g === 0);
  if (zeroTo(8) || (zeroTo(7) && groups[7] === 1)) return true; // :: and ::1
  const first = groups[0]!;
  // Teredo 2001:0::/32 tunnels to an obfuscated IPv4 client and to a relay of
  // the peer's choosing: refused as a whole rather than decoded.
  if (first === 0x2001 && groups[1] === 0) return true;
  if (first === 0x64 && groups[1] === 0xff9b && groups[2] === 1) return true; // 64:ff9b:1::/48 local-use NAT64
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
  if ((first & 0xffc0) === 0xfe80 || (first & 0xffc0) === 0xfec0) return true; // link-local, site-local
  if ((first & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/**
 * Whether an address literal must never be an outbound target. Unwraps IPv6
 * forms that carry an IPv4 address ({@link embeddedV4}) and checks the IPv4
 * inside, so `[::ffff:169.254.169.254]` or `[2002:a9fe:a9fe::]` cannot reach
 * the metadata service. Teredo and local-use NAT64 are refused whole. An
 * operator allowlist lifts the private/reserved check for the ranges it names,
 * never for metadata addresses.
 */
export function isBlockedOutboundAddress(
  ip: string,
  blockedIps: ReadonlySet<string> = DEFAULT_BLOCKED_IPS,
  allow: OutboundAllowlist = EMPTY_OUTBOUND_ALLOWLIST,
): boolean {
  const literal = normalizeHostname(ip);
  if (isHardBlocked(literal, blockedIps)) return true;
  if (!isNonPublic(literal)) return false;
  if (allowsAddress(allow, literal)) return false;
  // `::ffff:10.0.0.5` is allowed when the allowlist names 10.0.0.0/8.
  const groups = literal.includes(':') ? parseV6(literal) : null;
  const inner = groups ? embeddedV4(groups) : null;
  return !(inner && allowsAddress(allow, inner));
}

// ---------------------------------------------------------------------------
// Runtime wiring
// ---------------------------------------------------------------------------

/** Resolve a hostname to its IP address literals. */
export type HostnameResolver = (hostname: string) => Promise<string[]>;

interface OutboundGuardConfig {
  transport: PinnedOutboundTransport | null;
  allow: OutboundAllowlist;
}

let guardConfig: OutboundGuardConfig = { transport: null, allow: EMPTY_OUTBOUND_ALLOWLIST };

/**
 * Wires a pinned transport and the private-host allowlist into the guard.
 * Call it once at process start (LumiBase does so from its Node entry, with
 * the value of `OUTBOUND_ALLOW_PRIVATE_HOSTS`). Do not call it on Workers: no transport means no DNS check and no pinning there, only the
 * literal URL checks (Workers has no DNS API and no connect-address control).
 * Throws on an invalid allowlist entry.
 */
export function configureOutboundGuard(next: { transport?: PinnedOutboundTransport | null; allowPrivateHosts?: string | undefined }): void {
  guardConfig = { transport: next.transport ?? null, allow: parseOutboundAllowlist(next.allowPrivateHosts) };
}

/** What the guard can do in this process: `pinned` (Node) or `literal-only` (Workers, tests). */
export function outboundGuardMode(): 'pinned' | 'literal-only' {
  return guardConfig.transport ? 'pinned' : 'literal-only';
}

export interface OutboundUrlGuardOptions {
  allowPrivateNetwork?: boolean;
  allowLocalhost?: boolean;
  blockedHosts?: Iterable<string>;
  blockedIps?: Iterable<string>;
  /**
   * DNS resolver used to defeat DNS rebinding (a public hostname that resolves
   * to a private/metadata IP). When omitted, the configured runtime transport's
   * resolver is used (Node); with none (Workers) resolution is skipped. Pass
   * `null` to disable resolution entirely.
   */
  resolve?: HostnameResolver | null;
  /**
   * What to do when a resolver ran but the hostname did not resolve (an error
   * or no address). Default: REJECT (fail closed). `false` keeps the literal
   * verdict instead. `true` additionally rejects when no resolver exists.
   */
  requireDnsResolution?: boolean;
  /** Overrides the configured operator allowlist (tests). */
  allowPrivateHosts?: OutboundAllowlist;
  /** Most redirects {@link guardedFetch} follows when `redirect` is `follow` (default 5). */
  maxRedirects?: number;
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
 * private/reserved/link-local IP literals (including IPv6 forms that embed
 * one), cloud metadata endpoints, userinfo tricks, unsupported protocols. A
 * trailing dot (`localhost.`) is the same host and gets the same verdict.
 *
 * It CANNOT catch a public hostname that resolves to a private IP
 * (DNS rebinding). For that, use {@link resolveAndValidateOutboundUrl} or
 * {@link guardedFetch}.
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

  const allow = options.allowPrivateHosts ?? guardConfig.allow;
  const listed = allowsHost(allow, hostname);
  const blockedHosts = normalizeSet(options.blockedHosts ?? DEFAULT_BLOCKED_HOSTS);
  if (!options.allowLocalhost && !listed && (hostname === 'localhost' || hostname.endsWith('.localhost'))) {
    return { allowed: false, reason: 'Localhost targets are not allowed.' };
  }
  if (HARD_BLOCKED_HOSTS.has(hostname) || (!listed && blockedHosts.has(hostname))) {
    return { allowed: false, reason: 'Host is explicitly blocked.' };
  }

  const blockedIps = normalizeSet(options.blockedIps ?? DEFAULT_BLOCKED_IPS);
  if (isHardBlocked(hostname, blockedIps)) {
    return { allowed: false, reason: 'IP address is explicitly blocked.' };
  }

  if (!options.allowPrivateNetwork && isBlockedOutboundAddress(hostname, blockedIps, allow)) {
    return { allowed: false, reason: 'Private, loopback, link-local, and metadata IPs are not allowed.' };
  }

  return { allowed: true, url };
}

/**
 * Full outbound-URL validation: the synchronous checks above PLUS DNS
 * resolution of the hostname, re-checking each resolved IP. Fails closed when
 * a resolver ran and the name did not resolve. Use {@link guardedFetch} to
 * also CONNECT to a vetted address: checking here and then calling `fetch`
 * resolves the name again, which a rebinding DNS server can answer differently.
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

  const resolver = options.resolve === undefined ? (guardConfig.transport?.resolve ?? null) : options.resolve;
  if (!resolver) {
    // No resolver in this runtime (Workers): literal checks only, unless the
    // caller requires resolution.
    if (options.requireDnsResolution === true) {
      return { allowed: false, reason: 'DNS resolution is required but unavailable in this runtime.' };
    }
    return base;
  }

  let ips: string[];
  try {
    ips = await resolver(hostname);
  } catch {
    if (options.requireDnsResolution !== false) {
      return { allowed: false, reason: 'Hostname could not be resolved.' };
    }
    return base;
  }

  if (ips.length === 0) {
    if (options.requireDnsResolution !== false) {
      return { allowed: false, reason: 'Hostname resolved to no addresses.' };
    }
    return base;
  }

  const allow = options.allowPrivateHosts ?? guardConfig.allow;
  const listed = allowsHost(allow, hostname);
  const blockedIps = normalizeSet(options.blockedIps ?? DEFAULT_BLOCKED_IPS);
  for (const ip of ips) {
    const normalized = normalizeHostname(ip);
    if (isHardBlocked(normalized, blockedIps)) {
      return { allowed: false, reason: 'Hostname resolves to a blocked IP address.', resolvedIps: ips };
    }
    // An allowlisted name may resolve to private addresses (that is the point).
    if (!listed && isBlockedOutboundAddress(normalized, blockedIps, allow)) {
      return {
        allowed: false,
        reason: 'Hostname resolves to a private, loopback, link-local, or metadata IP.',
        resolvedIps: ips,
      };
    }
  }

  return { ...base, resolvedIps: ips };
}

/** {@link guardedFetch} refused a URL or a redirect hop (the request was not sent). */
export class OutboundBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OutboundBlockedError';
  }
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const DEFAULT_MAX_REDIRECTS = 5;
/** Headers dropped on a cross-origin redirect, as `fetch` drops them. */
const CROSS_ORIGIN_STRIPPED_HEADERS = ['authorization', 'cookie', 'proxy-authorization'];

/**
 * `fetch` through the SSRF guard. Every request, and every redirect hop, is
 * validated; on Node (a configured transport) the connection goes to the
 * address that was vetted, so a DNS answer that changes between the check and
 * the connect is never used. `redirect`:
 *   - `follow` (default): followed by hand, at most `maxRedirects` (5) hops,
 *     each one guarded; a cross-origin hop (any change of scheme, host or
 *     port, `http` -> `https` and apex <-> `www.` included) drops
 *     Authorization, Cookie and Proxy-Authorization, other headers follow,
 *     exactly as in `fetch`; 303, and 301/302 after POST, become a GET
 *     without a body, as in `fetch`.
 *   - `manual`: the 3xx is returned.
 *   - `error`: a 3xx throws.
 */
export async function guardedFetch(
  input: string,
  init?: RequestInit,
  options?: OutboundUrlGuardOptions,
): Promise<Response> {
  const mode = init?.redirect ?? 'follow';
  const maxRedirects = options?.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  let url = input;
  let hopInit: RequestInit = { ...init, redirect: mode === 'follow' ? 'manual' : mode };
  for (let hop = 0; ; hop++) {
    const res = await guardedFetchOnce(url, hopInit, options ?? {});
    if (mode !== 'follow' || !REDIRECT_STATUSES.has(res.status)) return res;
    const location = res.headers.get('location');
    if (!location) return res;
    await res.body?.cancel().catch(() => undefined);
    if (hop >= maxRedirects) throw new Error(`Too many redirects (more than ${maxRedirects}).`);
    const from = new URL(url);
    let next: URL;
    try {
      next = new URL(location, from);
    } catch {
      throw new OutboundBlockedError('Redirect location is invalid.');
    }
    hopInit = redirectInit(hopInit, res.status, from, next);
    url = next.href;
  }
}

async function guardedFetchOnce(url: string, init: RequestInit, options: OutboundUrlGuardOptions): Promise<Response> {
  const result = await resolveAndValidateOutboundUrl(url, options);
  if (!result.allowed || !result.url) {
    throw new OutboundBlockedError(result.reason ?? 'Outbound URL is not allowed.');
  }
  const transport = guardConfig.transport;
  const pinned = (result.resolvedIps ?? []).map(normalizeHostname);
  if (transport && pinned.length > 0) {
    // Every address was vetted above; the socket may use only these.
    const res = await transport.fetch(result.url, init, pinned);
    if (init.redirect === 'error' && REDIRECT_STATUSES.has(res.status)) {
      await res.body?.cancel().catch(() => undefined);
      throw new TypeError('Redirect refused (redirect: error).');
    }
    return res;
  }
  return fetch(result.url, init);
}

function redirectInit(init: RequestInit, status: number, from: URL, to: URL): RequestInit {
  const method = (init.method ?? 'GET').toUpperCase();
  const toGet = status === 303 ? method !== 'HEAD' : (status === 301 || status === 302) && method === 'POST';
  const headers = new Headers(init.headers);
  const out: RequestInit = { ...init };
  if (toGet) {
    out.method = 'GET';
    delete out.body;
    for (const h of ['content-type', 'content-length', 'content-encoding', 'content-language']) headers.delete(h);
  }
  if (from.origin !== to.origin) {
    for (const name of CROSS_ORIGIN_STRIPPED_HEADERS) headers.delete(name);
  }
  out.headers = headers;
  return out;
}

function isIpLiteral(hostname: string): boolean {
  // IPv6 literals contain a colon; IPv4 literals are four dotted decimal octets.
  if (hostname.includes(':')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

function normalizeSet(values: Iterable<string>): Set<string> {
  return new Set([...values].map(normalizeHostname).filter(Boolean));
}

/** Lowercase, brackets off, trailing dots off: `LOCALHOST.` and `localhost` are one host. */
function normalizeHostname(value: string): string {
  const host = value.trim().replace(/^\[/, '').replace(/\]$/, '');
  // A loop, not `/\.+$/`: that pattern is quadratic on a long run of dots that
  // does not end the string, and callers pass this function untrusted input.
  let end = host.length;
  while (end > 0 && host.charCodeAt(end - 1) === 0x2e) end -= 1;
  return host.slice(0, end).toLowerCase();
}
