/**
 * Strict "is this a public unicast address?" check for the extension bundle
 * fetcher (#647).
 *
 * `modules/anomaly/private-ip.ts` is a text-prefix check tuned for GeoIP and
 * deliberately permissive; an egress guard needs the opposite bias. This
 * parses the address to bytes, so every spelling of the same address
 * (`::ffff:a9fe:a9fe`, `0:0:0:0:0:ffff:169.254.169.254`, `[::1]`) gets the
 * same verdict, and refuses every special-purpose range (IANA IPv4/IPv6
 * Special-Purpose Address Registries) rather than only RFC 1918. Pure TS, so
 * it runs the same on Workers and Node.
 */

/** Parse a dotted-quad IPv4 literal to 4 bytes, or null. */
export function parseIpv4(text: string): number[] | null {
  const parts = text.split('.');
  if (parts.length !== 4) return null;
  const bytes: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n > 255) return null;
    bytes.push(n);
  }
  return bytes;
}

/** Parse an IPv6 literal (optionally bracketed, with an embedded IPv4 tail) to 16 bytes, or null. */
export function parseIpv6(raw: string): number[] | null {
  let text = raw.trim().toLowerCase();
  if (text.startsWith('[') && text.endsWith(']')) text = text.slice(1, -1);
  const zone = text.indexOf('%');
  if (zone !== -1) text = text.slice(0, zone);
  if (!text.includes(':')) return null;

  let tail: number[] = [];
  const lastColon = text.lastIndexOf(':');
  const last = text.slice(lastColon + 1);
  if (last.includes('.')) {
    const v4 = parseIpv4(last);
    if (!v4) return null;
    tail = v4;
    text = text.slice(0, lastColon + 1) + '0:0';
  }

  const halves = text.split('::');
  if (halves.length > 2) return null;
  const toGroups = (s: string): number[] | null => {
    if (s === '') return [];
    const out: number[] = [];
    for (const g of s.split(':')) {
      if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
      out.push(parseInt(g, 16));
    }
    return out;
  };
  const head = toGroups(halves[0] ?? '');
  const rest = halves.length === 2 ? toGroups(halves[1] ?? '') : [];
  if (!head || !rest) return null;
  let groups: number[];
  if (halves.length === 2) {
    const fill = 8 - head.length - rest.length;
    if (fill < 1) return null;
    groups = [...head, ...new Array<number>(fill).fill(0), ...rest];
  } else {
    groups = head;
  }
  if (groups.length !== 8) return null;
  const bytes: number[] = [];
  for (const g of groups) bytes.push(g >> 8, g & 0xff);
  if (tail.length === 4) bytes.splice(12, 4, ...tail);
  return bytes;
}

function v4IsPublic(b: number[]): boolean {
  const [a = 0, c = 0, d = 0] = b;
  if (a === 0) return false; //                      0.0.0.0/8 "this network"
  if (a === 10) return false; //                     10/8 private
  if (a === 100 && c >= 64 && c <= 127) return false; // 100.64/10 CGNAT (incl. 100.100.100.200 metadata)
  if (a === 127) return false; //                    loopback
  if (a === 169 && c === 254) return false; //       link-local (incl. 169.254.169.254 metadata)
  if (a === 172 && c >= 16 && c <= 31) return false; // 172.16/12 private
  if (a === 192 && c === 0 && d === 0) return false; // 192.0.0/24 IETF protocol assignments
  if (a === 192 && c === 0 && d === 2) return false; // TEST-NET-1
  if (a === 192 && c === 88 && d === 99) return false; // 6to4 relay anycast
  if (a === 192 && c === 168) return false; //       192.168/16 private
  if (a === 198 && (c === 18 || c === 19)) return false; // 198.18/15 benchmarking
  if (a === 198 && c === 51 && d === 100) return false; // TEST-NET-2
  if (a === 203 && c === 0 && d === 113) return false; // TEST-NET-3
  if (a >= 224) return false; //                     multicast, reserved, broadcast
  return true;
}

function v6IsPublic(b: number[]): boolean {
  const zeroUpTo = (n: number) => b.slice(0, n).every((x) => x === 0);
  // ::/96 — unspecified, loopback and the deprecated IPv4-compatible block.
  if (zeroUpTo(12)) return false;
  // ::ffff:0:0/96 — IPv4-mapped: judge the embedded IPv4.
  if (zeroUpTo(10) && b[10] === 0xff && b[11] === 0xff) return v4IsPublic(b.slice(12));
  // 64:ff9b::/96 — NAT64 well-known prefix: judge the embedded IPv4.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b.slice(4, 12).every((x) => x === 0)) {
    return v4IsPublic(b.slice(12));
  }
  // 64:ff9b:1::/48 — local-use NAT64.
  if (b[0] === 0x00 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b && b[4] === 0x00 && b[5] === 0x01) return false;
  // 100::/64 — discard-only.
  if (b[0] === 0x01 && b[1] === 0x00 && b.slice(2, 8).every((x) => x === 0)) return false;
  // 2001::/23 — IETF protocol assignments (Teredo 2001::/32 included), 2001:db8::/32 documentation.
  if (b[0] === 0x20 && b[1] === 0x01 && (b[2] ?? 0) < 0x02) return false;
  if (b[0] === 0x20 && b[1] === 0x01 && b[2] === 0x0d && b[3] === 0xb8) return false;
  // 2002::/16 — 6to4: judge the embedded IPv4.
  if (b[0] === 0x20 && b[1] === 0x02) return v4IsPublic(b.slice(2, 6));
  const first = b[0] ?? 0;
  if ((first & 0xfe) === 0xfc) return false; //      fc00::/7 unique local
  if (first === 0xfe && ((b[1] ?? 0) & 0xc0) === 0x80) return false; // fe80::/10 link-local
  if (first === 0xfe && ((b[1] ?? 0) & 0xc0) === 0xc0) return false; // fec0::/10 site-local (deprecated)
  if (first === 0xff) return false; //               multicast
  return true;
}

/**
 * `true` only for a syntactically valid IP literal in public unicast space.
 * Anything unparseable is NOT public (fail closed).
 */
export function isPublicIpAddress(ip: string): boolean {
  const v4 = parseIpv4(ip.trim());
  if (v4) return v4IsPublic(v4);
  const v6 = parseIpv6(ip);
  if (v6) return v6IsPublic(v6);
  return false;
}

/** Whether `host` (a URL hostname) is an IP literal rather than a DNS name. */
export function isIpLiteralHost(host: string): boolean {
  return parseIpv4(host) !== null || parseIpv6(host) !== null;
}
