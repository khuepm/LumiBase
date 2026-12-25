/**
 * Resolve the client IP for a Hono request following design §6.1
 * (admin-setup-wizard, task 5.4), hardened by B160.
 *
 * The Login_Guard derives counter keys (Req 8.1) and audit-log entries
 * (Req 15.2) from this IP. The runtime is decided by whether the request
 * arrived over a Node socket (`@hono/node-server` passes an `incoming`
 * binding), **not** by whether a peer address was found:
 *
 * **Cloudflare Workers** (no `incoming`): `CF-Connecting-IP` is used, as
 * only Cloudflare's edge can set it there; otherwise `'unknown'`.
 *
 * **Node / Docker** (`incoming` present):
 *   1. `CF-Connecting-IP` is **never** trusted. A trusted proxy list says
 *      "this hop writes X-Forwarded-For correctly", not "this hop strips
 *      CF-Connecting-IP"; nginx, Caddy and Traefik pass it through.
 *      Cloudflare's edge also appends the visitor to X-Forwarded-For, so
 *      Cloudflare / `cloudflared` deployments are covered by step 2.
 *   2. `X-Forwarded-For` is honoured only when the TCP peer is listed in
 *      `LUMIBASE_TRUSTED_PROXIES`. The list is walked **right to left**,
 *      skipping hops that are themselves trusted proxies; the first
 *      untrusted entry is the client (nginx `real_ip_recursive`). Entries
 *      further left were written by the client and are ignored. If that
 *      entry is not an IP address, the socket peer is used instead.
 *   3. Otherwise the socket peer. If the socket has no address (already
 *      destroyed, or a unix-socket listener) the result is `'unknown'`,
 *      never a header.
 *
 * Every returned address is canonical: IPv4 and IPv4-mapped IPv6 as
 * dotted IPv4, IPv6 in RFC 5952 form, loopback as `'127.0.0.1'` / `'::1'`
 * (Req 8.5's dev bypass relies on that). The same client therefore gets
 * the same rate-limit key whether Node listens on `0.0.0.0` or `::`.
 *
 * The function deliberately doesn't import the runtime-specific
 * `getConnInfo` helper from `@hono/node-server` or
 * `hono/cloudflare-workers/conninfo` — pulling either would break
 * portability between deploys. The socket is read structurally from the
 * `{ incoming }` binding that `serve.ts` merges into `c.env`. A caller or
 * test can override it with {@link ExtractClientIpOptions}.
 *
 * Validates: Requirement 8.4 (design §6.1).
 */

import type { Context } from 'hono';
import type { AppEnv } from '../../env';

const CF_CONNECTING_IP = 'cf-connecting-ip';
const X_FORWARDED_FOR = 'x-forwarded-for';
const TRUSTED_PROXIES_ENV = 'LUMIBASE_TRUSTED_PROXIES';

/** Canonical loopback strings used by Req 8.5's dev bypass. */
const LOOPBACK_V4 = '127.0.0.1' as const;
const LOOPBACK_V6 = '::1' as const;
const FALLBACK_UNKNOWN = 'unknown';

/**
 * The request's TCP socket, as far as the resolver cares. `null` from a
 * resolver means "no socket" (Cloudflare Workers); a socket whose
 * `remoteAddress` is `null` is a Node request with no known peer.
 */
export interface SocketPeer {
  remoteAddress: string | null;
}

/**
 * Per-call hooks for {@link extractClientIp}. Production uses the Node
 * socket binding; tests inject stubs so the resolver can be exercised
 * without a server.
 */
export interface ExtractClientIpOptions {
  /**
   * Resolve the request's socket. Return `null` when the request has no
   * socket (Workers). Defaults to {@link nodeSocketPeer}. Takes
   * precedence over {@link getRemoteAddress}.
   */
  getSocketPeer?: (c: Context<AppEnv>) => SocketPeer | null;
  /**
   * Shorthand for a Node socket with a fixed peer: the request is always
   * treated as Node, and `null` / `undefined` means a Node socket with no
   * known peer (it does **not** switch to Workers behaviour).
   */
  getRemoteAddress?: (c: Context<AppEnv>) => string | null | undefined;
}

/**
 * Resolve the client IP for the current Hono request.
 *
 * @returns A non-empty string. Falls back to `'unknown'` only when
 *          every signal is missing — that string is intentionally not
 *          a valid IP so it can't accidentally collide with a real
 *          counter key.
 */
export function extractClientIp(
  c: Context<AppEnv>,
  options?: ExtractClientIpOptions,
): string {
  // An end-user address from an authenticated internal caller (#1250):
  // verified by `withForwardedClientIp`, never read from a header here.
  const forwarded = typeof c.get === 'function' ? c.get('forwardedClientIp') : undefined;
  if (forwarded) return forwarded;

  const socket = resolveSocket(c, options);

  // Workers: no socket, CF-Connecting-IP comes from Cloudflare's edge.
  if (socket === null) {
    const cf = sanitizeHeader(c.req.header(CF_CONNECTING_IP));
    return cf ? canonicalIp(cf) : FALLBACK_UNKNOWN;
  }

  // Node: the socket peer decides whether any header is trusted.
  const remote = sanitizeHeader(socket.remoteAddress);
  if (!remote) return FALLBACK_UNKNOWN;
  const peer = canonicalIp(remote);

  const trusted = parseTrustedProxies(readEnvString(c, TRUSTED_PROXIES_ENV));
  if (trusted.length > 0 && matchesTrusted(peer, trusted)) {
    const client = resolveForwardedFor(c.req.header(X_FORWARDED_FOR), trusted);
    if (client) return client;
  }
  return peer;
}

function resolveSocket(
  c: Context<AppEnv>,
  options: ExtractClientIpOptions | undefined,
): SocketPeer | null {
  if (options?.getSocketPeer) return options.getSocketPeer(c);
  if (options?.getRemoteAddress) {
    return { remoteAddress: options.getRemoteAddress(c) ?? null };
  }
  return nodeSocketPeer(c);
}

/**
 * Walk `X-Forwarded-For` right to left behind a trusted peer. Each hop
 * appends the address it received the request from, so the right-most
 * entry was written by the trusted peer itself; entries that are trusted
 * proxies are skipped and the first untrusted one is the client. Returns
 * `null` (caller falls back to the socket peer) when the header is
 * missing, the chosen entry is not an IP, or every entry is a trusted
 * proxy (no client was recorded).
 */
export function resolveForwardedFor(
  xff: string | null | undefined,
  trusted: readonly TrustedProxyEntry[],
): string | null {
  if (typeof xff !== 'string') return null;
  const hops = xff.split(',').map((h) => h.trim()).filter((h) => h.length > 0);
  for (let i = hops.length - 1; i >= 0; i--) {
    const bytes = parseIpToBytes(hops[i]!);
    if (!bytes) return null;
    if (matchesTrustedBytes(bytes, trusted)) continue;
    return formatIpBytes(bytes);
  }
  return null;
}

/**
 * The client IP resolved by the audit-context middleware (`c.get('ip')`),
 * or `null` when it is missing or the `'unknown'` sentinel — for columns
 * where "no IP" should be stored as null, not as a string.
 */
export function knownClientIp(c: Context<AppEnv>): string | null {
  const ip = c.get('ip');
  return ip && ip !== FALLBACK_UNKNOWN ? ip : null;
}

/**
 * Socket of a request served by `@hono/node-server`, which passes
 * `{ incoming, outgoing }` as bindings (`serve.ts` merges them into
 * `c.env`). Read structurally so this module never imports the Node
 * adapter. Returns `null` only when there is no `incoming` (Workers); a
 * Node request whose socket has no address yields `remoteAddress: null`.
 */
export function nodeSocketPeer(c: Context<AppEnv>): SocketPeer | null {
  const env = c.env as unknown as
    | { incoming?: { socket?: { remoteAddress?: unknown } | null } | null }
    | undefined;
  const incoming = env?.incoming;
  if (incoming === undefined || incoming === null || typeof incoming !== 'object') {
    return null;
  }
  const addr = incoming.socket?.remoteAddress;
  return { remoteAddress: typeof addr === 'string' ? addr : null };
}

/** The socket peer address on Node, `null` otherwise (or when unknown). */
export function nodeSocketRemoteAddress(c: Context<AppEnv>): string | null {
  return nodeSocketPeer(c)?.remoteAddress ?? null;
}

// ── Canonical form ──────────────────────────────────────────────────────

/**
 * Canonical text form of an IP: dotted IPv4 for IPv4 and IPv4-mapped
 * IPv6, RFC 5952 for IPv6 (lower case, longest zero run compressed),
 * `'127.0.0.1'` / `'::1'` for loopback. Input that is not an IP is
 * returned trimmed.
 */
export function canonicalIp(ip: string): string {
  const trimmed = ip.trim();
  const bytes = parseIpToBytes(trimmed);
  return bytes ? formatIpBytes(bytes) : trimmed;
}

function formatIpBytes(bytes: Uint8Array): string {
  if (isLoopbackBytes(bytes)) {
    return bytes.length === 4 ? LOOPBACK_V4 : LOOPBACK_V6;
  }
  if (bytes.length === 4) return Array.from(bytes).join('.');
  const groups: number[] = [];
  for (let i = 0; i < 16; i += 2) groups.push((bytes[i]! << 8) | bytes[i + 1]!);
  // Longest run of ≥2 zero groups, first one on a tie (RFC 5952 §4.2).
  let bestStart = -1;
  let bestLen = 0;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) {
      bestStart = i;
      bestLen = j - i;
    }
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (bestLen < 2) return hex.join(':');
  const left = hex.slice(0, bestStart).join(':');
  const right = hex.slice(bestStart + bestLen).join(':');
  return `${left}::${right}`;
}

// ── Loopback canonicalisation ───────────────────────────────────────────

/**
 * Canonicalise loopback IPs. Only the exact loopback addresses listed
 * in Req 8.5 are normalised — non-loopback IPs are returned unchanged
 * (after trimming). Specifically:
 *
 *   - `127.0.0.1` → `'127.0.0.1'`
 *   - `::1` and any equivalent IPv6 byte pattern (compressed,
 *     fully-expanded with leading zeros, etc.) → `'::1'`
 *   - `::ffff:127.0.0.1` (IPv4-mapped IPv6 loopback, in any of its
 *     written forms) → `'127.0.0.1'`
 *
 * Other IPv4 addresses in `127.0.0.0/8` are left as-is — the spec only
 * gives `127.0.0.1` and `::1` as canonical loopback forms (Req 8.5).
 * Mapping the entire /8 would change behaviour for operators who
 * deliberately use a non-`.1` loopback for diagnostics.
 *
 * Implementation note: rather than enumerate every textual form of
 * the loopback addresses, we delegate to {@link parseIpToBytes} and
 * compare the parsed byte pattern. That keeps the canonicaliser in
 * lockstep with the IP parser used for trusted-proxy CIDR matching —
 * if a form is recognised by one, it's recognised by the other.
 */
export function canonicalLoopback(ip: string): string {
  const trimmed = ip.trim();
  if (trimmed.length === 0) return trimmed;

  const bytes = parseIpToBytes(trimmed);
  if (bytes && isLoopbackBytes(bytes)) {
    return bytes.length === 4 ? LOOPBACK_V4 : LOOPBACK_V6;
  }

  return trimmed;
}

/**
 * Byte-level loopback check. Folded IPv4 (4 bytes) matches `127.x.x.x`
 * with the final octet being `1`; full IPv6 (16 bytes) matches
 * `::1` exactly.
 */
function isLoopbackBytes(bytes: Uint8Array): boolean {
  if (bytes.length === 4) {
    return (
      bytes[0] === 127 && bytes[1] === 0 && bytes[2] === 0 && bytes[3] === 1
    );
  }
  if (bytes.length === 16) {
    for (let i = 0; i < 15; i++) {
      if (bytes[i] !== 0) return false;
    }
    return bytes[15] === 1;
  }
  return false;
}

// ── Trusted proxy matching (CIDR + literal) ─────────────────────────────

/** One parsed `LUMIBASE_TRUSTED_PROXIES` entry; a literal is a full-length prefix. */
export interface TrustedProxyEntry {
  readonly network: Uint8Array;
  readonly prefix: number;
}

const warnedEntries = new Set<string>();

function warnOnce(key: string, message: string): void {
  if (warnedEntries.has(key)) return;
  warnedEntries.add(key);
  console.warn(`[trusted-proxies] ${message}`);
}

/** Test hook: forget which entries were already warned about. */
export function resetTrustedProxyWarnings(): void {
  warnedEntries.clear();
}

/**
 * Parse `LUMIBASE_TRUSTED_PROXIES` (comma-separated IPs and CIDRs).
 * Literals and networks are compared as bytes, so `172.18.0.5` matches a
 * peer reported as `::ffff:172.18.0.5` and `2001:DB8::1` matches
 * `2001:db8::1`. Malformed entries are skipped (a typo must not 500 every
 * request) with a one-time warning, as is a `/0` entry, which is kept but
 * trusts every client of that family.
 */
export function parseTrustedProxies(
  trustedCsv: string | undefined,
): TrustedProxyEntry[] {
  if (!trustedCsv) return [];
  const entries: TrustedProxyEntry[] = [];
  for (const rawEntry of trustedCsv.split(',')) {
    const entry = rawEntry.trim();
    if (entry.length === 0) continue;

    const slash = entry.indexOf('/');
    const networkStr = slash === -1 ? entry : entry.slice(0, slash);
    const network = parseIpToBytes(networkStr);
    if (!network) {
      warnOnce(entry, `ignoring malformed LUMIBASE_TRUSTED_PROXIES entry "${entry}"`);
      continue;
    }
    // A mapped network (`::ffff:10.0.0.0/104`) folds to IPv4 bytes; its
    // prefix counts the 96 mapping bits, so shift it back to IPv4 bits.
    const mappedV6 = network.length === 4 && networkStr.includes(':');
    const bits = network.length * 8;
    let prefix = bits;
    if (slash !== -1) {
      const prefixStr = entry.slice(slash + 1);
      if (!/^\d{1,3}$/.test(prefixStr)) {
        warnOnce(entry, `ignoring malformed LUMIBASE_TRUSTED_PROXIES entry "${entry}"`);
        continue;
      }
      prefix = Number(prefixStr) - (mappedV6 ? 96 : 0);
      if (prefix < 0 || prefix > bits) {
        warnOnce(entry, `ignoring malformed LUMIBASE_TRUSTED_PROXIES entry "${entry}"`);
        continue;
      }
      if (prefix === 0) {
        warnOnce(
          entry,
          `LUMIBASE_TRUSTED_PROXIES entry "${entry}" trusts every client; ` +
            'any of them can set X-Forwarded-For and choose its IP',
        );
      }
    }
    entries.push({ network, prefix });
  }
  return entries;
}

function matchesTrustedBytes(
  ip: Uint8Array,
  trusted: readonly TrustedProxyEntry[],
): boolean {
  for (const t of trusted) {
    if (t.network.length !== ip.length) continue;
    if (cidrPrefixMatches(ip, t.network, t.prefix)) return true;
  }
  return false;
}

function matchesTrusted(ip: string, trusted: readonly TrustedProxyEntry[]): boolean {
  const bytes = parseIpToBytes(ip);
  return bytes !== null && matchesTrustedBytes(bytes, trusted);
}

/**
 * `true` when `remote` matches any entry of `trustedCsv` (IP literals or
 * CIDR blocks, compared as bytes). See {@link parseTrustedProxies}.
 */
export function isTrustedProxy(
  remote: string,
  trustedCsv: string | undefined,
): boolean {
  const trusted = parseTrustedProxies(trustedCsv);
  return trusted.length > 0 && matchesTrusted(remote, trusted);
}

function cidrPrefixMatches(
  ip: Uint8Array,
  network: Uint8Array,
  prefix: number,
): boolean {
  let bitsLeft = prefix;
  for (let i = 0; i < ip.length && bitsLeft > 0; i++) {
    if (bitsLeft >= 8) {
      if (ip[i] !== network[i]) return false;
      bitsLeft -= 8;
    } else {
      const mask = (0xff << (8 - bitsLeft)) & 0xff;
      if ((ip[i]! & mask) !== (network[i]! & mask)) return false;
      bitsLeft = 0;
    }
  }
  return true;
}

// ── IP parsing ──────────────────────────────────────────────────────────

/**
 * Parse an IP literal into its raw bytes. Returns `null` on anything
 * that isn't a syntactically-valid IPv4 or IPv6 address. Supports:
 *
 *   - Dotted IPv4 (`'10.0.0.1'`).
 *   - IPv4-mapped IPv6 (`'::ffff:10.0.0.1'`) → 4-byte IPv4
 *     representation, so it matches against IPv4 CIDRs in the trusted
 *     proxy list.
 *   - Compressed IPv6 (`'::1'`, `'2001:db8::1'`) → 16 bytes.
 *
 * Zone identifiers (`'fe80::1%eth0'`) are stripped before parsing.
 */
export function parseIpToBytes(ip: string): Uint8Array | null {
  const trimmed = ip.trim();
  if (trimmed.length === 0) return null;

  // IPv4 dotted-quad.
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(trimmed)) {
    return parseIpv4(trimmed);
  }

  // Strip zone id before IPv6 parsing.
  const lower = trimmed.toLowerCase();
  const zoneIdx = lower.indexOf('%');
  const noZone = zoneIdx === -1 ? lower : lower.slice(0, zoneIdx);
  // Allow IPv6 + optional embedded IPv4 trailer.
  if (!/^[0-9a-f:.]+$/.test(noZone)) return null;
  return parseIpv6(noZone);
}

function parseIpv4(ip: string): Uint8Array | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  const bytes = new Uint8Array(4);
  for (let i = 0; i < 4; i++) {
    const n = Number.parseInt(parts[i]!, 10);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    bytes[i] = n;
  }
  return bytes;
}

function parseIpv6(ip: string): Uint8Array | null {
  // Reject `:::` and friends — at most one `::` is allowed.
  const dcMatches = ip.match(/::/g);
  if (dcMatches && dcMatches.length > 1) return null;

  // Detect a trailing IPv4 dotted-quad (RFC 4291 §2.2.3). It expands
  // into the final two 16-bit groups, e.g.
  // `0:0:0:0:0:ffff:127.0.0.1` becomes
  // `0:0:0:0:0:ffff:7f00:0001` (16-byte form). After folding, the
  // remainder of the string is parsed by the standard IPv6 path.
  let trailingV4Bytes: Uint8Array | null = null;
  const lastColon = ip.lastIndexOf(':');
  const tail = lastColon === -1 ? '' : ip.slice(lastColon + 1);
  if (tail.includes('.')) {
    trailingV4Bytes = parseIpv4(tail);
    if (!trailingV4Bytes) return null;
    ip = ip.slice(0, lastColon);
    // `::ffff:127.0.0.1` → after slicing tail+last colon we get
    // `::ffff`, which is not a valid IPv6 (would need 7 colons or a
    // `::`). The trick: append the two reconstructed hex groups so
    // the rest of the IPv6 parsing path produces 16 bytes correctly.
    const hi =
      ((trailingV4Bytes[0]! << 8) | trailingV4Bytes[1]!).toString(16);
    const lo =
      ((trailingV4Bytes[2]! << 8) | trailingV4Bytes[3]!).toString(16);
    ip = `${ip}:${hi}:${lo}`;
  }

  const dcIdx = ip.indexOf('::');
  let groups: string[];
  if (dcIdx === -1) {
    groups = ip.split(':');
    if (groups.length !== 8) return null;
  } else {
    const left = ip.slice(0, dcIdx);
    const right = ip.slice(dcIdx + 2);
    const leftGroups = left.length > 0 ? left.split(':') : [];
    const rightGroups = right.length > 0 ? right.split(':') : [];
    const missing = 8 - leftGroups.length - rightGroups.length;
    if (missing < 0) return null;
    groups = [
      ...leftGroups,
      ...Array<string>(missing).fill('0'),
      ...rightGroups,
    ];
  }
  if (groups.length !== 8) return null;

  const bytes = new Uint8Array(16);
  for (let i = 0; i < 8; i++) {
    const g = groups[i]!;
    if (g.length === 0 || g.length > 4) return null;
    const n = Number.parseInt(g, 16);
    if (!Number.isFinite(n) || n < 0 || n > 0xffff) return null;
    bytes[i * 2] = (n >> 8) & 0xff;
    bytes[i * 2 + 1] = n & 0xff;
  }

  // IPv4-mapped IPv6 (`::ffff:a.b.c.d` and its expanded form): fold
  // back to the 4 IPv4 bytes so trusted-proxy CIDRs declared as IPv4
  // (`10.0.0.0/8`) still match a Workers-surfaced IPv4-mapped peer
  // and so {@link canonicalLoopback} can normalise to `127.0.0.1`.
  if (isV4MappedPrefix(bytes)) {
    return bytes.slice(12, 16);
  }
  return bytes;
}

/**
 * `true` when the 16-byte IPv6 representation has the IPv4-mapped
 * prefix (`::ffff:`), i.e. ten leading zero bytes followed by
 * `0xff 0xff`.
 */
function isV4MappedPrefix(bytes: Uint8Array): boolean {
  for (let i = 0; i < 10; i++) if (bytes[i] !== 0) return false;
  return bytes[10] === 0xff && bytes[11] === 0xff;
}

// ── Header / env helpers ────────────────────────────────────────────────

/**
 * Trim a header / resolver value and reject blank inputs. Returns
 * `null` for any falsy or whitespace-only value so the caller can
 * cleanly fall through to the next signal in the chain.
 */
function sanitizeHeader(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length === 0 ? null : trimmed;
}

/**
 * Read a string env var off Hono's bindings. Returns `undefined` for
 * missing or non-string values so {@link parseTrustedProxies} can no-op
 * without an extra type guard at the call site.
 */
function readEnvString(
  c: Context<AppEnv>,
  key: string,
): string | undefined {
  const env = c.env as unknown as Record<string, unknown> | undefined;
  if (!env) return undefined;
  const value = env[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}
