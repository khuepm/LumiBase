import { afterEach, describe, it, expect, vi } from 'vitest';
import { Hono } from 'hono';
import type { Context } from 'hono';

import {
  canonicalLoopback,
  extractClientIp,
  isTrustedProxy,
  canonicalIp,
  parseIpToBytes,
  parseTrustedProxies,
  resetTrustedProxyWarnings,
} from '../ip-extract';
import type { AppEnv } from '../../../env';

/**
 * Feature: admin-setup-wizard, task 5.4 — client IP resolution.
 *
 * Covers Req 8.4 + design §6.1: the LoginGuard derives counter keys
 * and audit metadata from this resolver, so the trust order
 * (CF-Connecting-IP → trusted-XFF → socket) and loopback
 * canonicalisation must be exact.
 *
 * Validates: Requirements 8.4 (and Req 8.5's loopback canonical form
 * via {@link canonicalLoopback}).
 */

// ── Test helpers ────────────────────────────────────────────────────────

interface BuildCtxOptions {
  headers?: Record<string, string>;
  env?: Record<string, unknown>;
  /** Node socket peer; `null` = Node socket with no address. */
  remote?: string | null;
  /** Cloudflare Workers: the request has no socket at all. */
  workers?: boolean;
}

/**
 * Build a Hono Context that mirrors the production wiring. We use a
 * real Hono app rather than hand-rolling a context fake so:
 *
 *   - `c.req.header(...)` casing, normalisation, and undefined-on-miss
 *     behaviour comes from Hono itself (avoids drift if Hono changes).
 *   - `c.env` is populated from `app.fetch(req, env)`, which is the
 *     same path Workers + the Node adapter take.
 *
 * The route stashes the resolved IP on `Variables.requestId` (the
 * cheapest already-typed string slot) so the test can recover it
 * from the response body.
 */
async function resolveIp(opts: BuildCtxOptions): Promise<string> {
  const app = new Hono<AppEnv>();
  let captured = '';
  app.get('/probe', (c) => {
    captured = extractClientIp(c, {
      getSocketPeer: () =>
        opts.workers ? null : { remoteAddress: opts.remote ?? null },
    });
    return c.text('ok');
  });

  const headers = new Headers();
  for (const [k, v] of Object.entries(opts.headers ?? {})) headers.set(k, v);
  const req = new Request('http://localhost/probe', { method: 'GET', headers });
  await app.fetch(req, opts.env as never);
  return captured;
}

/** Direct context probe for the few tests that need to assert on the
 * resolver's interaction with the typed `Context` (rather than
 * round-tripping through `app.fetch`). */
function buildContext(opts: BuildCtxOptions): Context<AppEnv> {
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.headers ?? {})) {
    headers[k.toLowerCase()] = v;
  }
  const c = {
    req: {
      header: (name: string) => headers[name.toLowerCase()],
    },
    env: opts.env ?? {},
  } as unknown as Context<AppEnv>;
  return c;
}

// ── extractClientIp: header precedence ─────────────────────────────────

describe('extractClientIp — header precedence (Req 8.4)', () => {
  it('on Node, never prefers CF-Connecting-IP over X-Forwarded-For from a trusted peer (#1119 review 2)', async () => {
    // A trusted nginx/Caddy/Traefik passes CF-Connecting-IP through
    // unchanged, so a client behind it could choose its IP with it.
    const ip = await resolveIp({
      headers: {
        'CF-Connecting-IP': '6.6.6.6',
        'X-Forwarded-For': '203.0.113.9',
      },
      env: { LUMIBASE_TRUSTED_PROXIES: '172.16.0.0/12' },
      remote: '172.18.0.5',
    });
    expect(ip).toBe('203.0.113.9');
  });

  it('ignores CF-Connecting-IP from a socket peer that is not a trusted proxy (B160)', async () => {
    // Docker/Node: a socket peer exists, so the header is client-supplied
    // unless that peer is a configured proxy. Trusting it would let any
    // client pick its own rate-limit bucket.
    const ip = await resolveIp({
      headers: { 'CF-Connecting-IP': '203.0.113.5' },
      env: {},
      remote: '198.51.100.42',
    });
    expect(ip).toBe('198.51.100.42');
  });

  it('ignores CF-Connecting-IP even from a trusted proxy peer when no XFF is sent (#1119 review 2)', async () => {
    const ip = await resolveIp({
      headers: { 'CF-Connecting-IP': '203.0.113.5' },
      env: { LUMIBASE_TRUSTED_PROXIES: '172.16.0.0/12' },
      remote: '172.18.0.2',
    });
    expect(ip).toBe('172.18.0.2');
  });

  it('cloudflared in front of Node: the visitor comes from the XFF Cloudflare appended', async () => {
    // The client sent its own XFF; Cloudflare's edge appended the real
    // visitor; cloudflared (trusted) forwards it.
    const ip = await resolveIp({
      headers: { 'CF-Connecting-IP': '6.6.6.6', 'X-Forwarded-For': '6.6.6.6, 203.0.113.9' },
      env: { LUMIBASE_TRUSTED_PROXIES: '172.18.0.2' },
      remote: '172.18.0.2',
    });
    expect(ip).toBe('203.0.113.9');
  });

  it('uses X-Forwarded-For when remote is in LUMIBASE_TRUSTED_PROXIES (literal)', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '203.0.113.5' },
      env: { LUMIBASE_TRUSTED_PROXIES: '10.0.0.1, 10.0.0.2' },
      remote: '10.0.0.2',
    });
    expect(ip).toBe('203.0.113.5');
  });

  it('uses X-Forwarded-For when remote is in LUMIBASE_TRUSTED_PROXIES (CIDR)', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '203.0.113.5' },
      env: { LUMIBASE_TRUSTED_PROXIES: '10.0.0.0/8, 192.168.0.0/16' },
      remote: '10.99.42.7',
    });
    expect(ip).toBe('203.0.113.5');
  });

  it('ignores X-Forwarded-For when remote is NOT a trusted proxy', async () => {
    // Untrusted forwarder — must not bypass the IP rate limiter
    // (Req 8.2). The socket address wins instead.
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '203.0.113.5' },
      env: { LUMIBASE_TRUSTED_PROXIES: '10.0.0.0/8' },
      remote: '198.51.100.42',
    });
    expect(ip).toBe('198.51.100.42');
  });

  it('ignores X-Forwarded-For when LUMIBASE_TRUSTED_PROXIES is unset', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '203.0.113.5' },
      env: {},
      remote: '198.51.100.42',
    });
    expect(ip).toBe('198.51.100.42');
  });

  it('ignores X-Forwarded-For when LUMIBASE_TRUSTED_PROXIES is empty/whitespace', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '203.0.113.5' },
      env: { LUMIBASE_TRUSTED_PROXIES: '   ' },
      remote: '10.0.0.1',
    });
    expect(ip).toBe('10.0.0.1');
  });

  it('falls back to the remote socket when no header is present', async () => {
    const ip = await resolveIp({
      headers: {},
      env: {},
      remote: '198.51.100.42',
    });
    expect(ip).toBe('198.51.100.42');
  });

  it("returns 'unknown' when every signal is missing", async () => {
    expect(await resolveIp({ headers: {}, env: {}, remote: null })).toBe('unknown');
    expect(await resolveIp({ headers: {}, env: {}, workers: true })).toBe('unknown');
  });

  it('uses CF-Connecting-IP on Workers (no socket), unchanged by B160', async () => {
    const ip = await resolveIp({
      headers: { 'CF-Connecting-IP': '203.0.113.5', 'X-Forwarded-For': '6.6.6.6' },
      env: {},
      workers: true,
    });
    expect(ip).toBe('203.0.113.5');
  });

  it("on Node with no socket address, returns 'unknown' instead of trusting CF-Connecting-IP (#1119 review 3)", async () => {
    // Destroyed socket / unix-socket listener: `incoming` exists but
    // `remoteAddress` is undefined. That is not Workers.
    const ip = await resolveIp({
      headers: { 'CF-Connecting-IP': '6.6.6.6', 'X-Forwarded-For': '6.6.6.7' },
      env: { LUMIBASE_TRUSTED_PROXIES: '0.0.0.0/0' },
      remote: null,
    });
    expect(ip).toBe('unknown');
  });

  it('default resolver: Node request with an incoming binding but no remoteAddress is not Workers (#1119 review 3)', async () => {
    const app = new Hono<AppEnv>();
    let captured = '';
    app.get('/probe', (c) => {
      captured = extractClientIp(c);
      return c.text('ok');
    });
    const req = new Request('http://localhost/probe', {
      headers: { 'CF-Connecting-IP': '6.6.6.6' },
    });
    await app.fetch(req, { incoming: { socket: { remoteAddress: undefined } } } as never);
    expect(captured).toBe('unknown');
    await app.fetch(req, { incoming: { socket: null } } as never);
    expect(captured).toBe('unknown');
    // Workers bindings carry no `incoming`: CF-Connecting-IP is used.
    await app.fetch(req, {} as never);
    expect(captured).toBe('6.6.6.6');
  });
});

// ── X-Forwarded-For parsing ────────────────────────────────────────────

describe('X-Forwarded-For right-to-left walk (#1119 review 1)', () => {
  const TRUSTED = { LUMIBASE_TRUSTED_PROXIES: '172.16.0.0/12' };
  const PEER = '172.18.0.5';

  it('takes the right-most entry appended by the trusted proxy, not the client-written left one', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '6.6.6.6, 203.0.113.9' },
      env: TRUSTED,
      remote: PEER,
    });
    expect(ip).toBe('203.0.113.9');
  });

  it('skips hops that are themselves trusted proxies', async () => {
    // client → CDN edge (trusted 198.51.100.0/24) → nginx (peer)
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '6.6.6.6, 203.0.113.9, 198.51.100.7' },
      env: { LUMIBASE_TRUSTED_PROXIES: '172.16.0.0/12, 198.51.100.0/24' },
      remote: PEER,
    });
    expect(ip).toBe('203.0.113.9');
  });

  it('does not walk past the first untrusted hop', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '203.0.113.9, 70.41.3.18, 150.172.238.178' },
      env: TRUSTED,
      remote: PEER,
    });
    expect(ip).toBe('150.172.238.178');
  });

  it('falls back to the socket peer when the chosen entry is not an IP', async () => {
    for (const xff of ['lolnotanip', '203.0.113.9, lolnotanip', '1.2.3.4:5678']) {
      const ip = await resolveIp({ headers: { 'X-Forwarded-For': xff }, env: TRUSTED, remote: PEER });
      expect(ip).toBe(PEER);
    }
  });

  it('falls back to the socket peer when every entry is a trusted proxy', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '172.18.0.9, 172.18.0.8' },
      env: TRUSTED,
      remote: PEER,
    });
    expect(ip).toBe(PEER);
  });

  it('trims whitespace and skips empty entries', async () => {
    expect(
      await resolveIp({ headers: { 'X-Forwarded-For': '  6.6.6.6 , , 203.0.113.9  , ' }, env: TRUSTED, remote: PEER }),
    ).toBe('203.0.113.9');
    expect(
      await resolveIp({ headers: { 'X-Forwarded-For': '   ,  ,   ' }, env: TRUSTED, remote: PEER }),
    ).toBe(PEER);
  });

  it('supports IPv6 entries and canonicalises them', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '2001:db8::6, 2001:DB8:0:0:0:0:0:9' },
      env: { LUMIBASE_TRUSTED_PROXIES: '2001:db8::ff' },
      remote: '2001:db8::ff',
    });
    expect(ip).toBe('2001:db8::9');
  });

  it('folds an IPv4-mapped XFF entry to dotted IPv4', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '::ffff:203.0.113.9' },
      env: TRUSTED,
      remote: PEER,
    });
    expect(ip).toBe('203.0.113.9');
  });
});

// ── Dual-stack / canonical form ────────────────────────────────────────

describe('IPv4-mapped peers and canonical form (#1119 review, smaller points)', () => {
  it('a bare IPv4 literal in LUMIBASE_TRUSTED_PROXIES matches an IPv4-mapped peer', async () => {
    // Node listening on `::` reports an IPv4 client as ::ffff:a.b.c.d.
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '203.0.113.9' },
      env: { LUMIBASE_TRUSTED_PROXIES: '172.18.0.5' },
      remote: '::ffff:172.18.0.5',
    });
    expect(ip).toBe('203.0.113.9');
  });

  it('keys an IPv4-mapped peer as dotted IPv4, the same as on an IPv4 listener', async () => {
    expect(await resolveIp({ env: {}, remote: '::ffff:198.51.100.42' })).toBe('198.51.100.42');
    expect(await resolveIp({ env: {}, remote: '198.51.100.42' })).toBe('198.51.100.42');
  });

  it('canonicalises IPv6 peers (case, zero padding)', async () => {
    expect(await resolveIp({ env: {}, remote: '2001:0DB8:0000:0000:0000:0000:0000:0001' })).toBe('2001:db8::1');
  });

  it('canonicalIp: dotted IPv4, RFC 5952 IPv6, loopback, non-IP passthrough', () => {
    expect(canonicalIp('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(canonicalIp('::FFFF:0102:0304')).toBe('1.2.3.4');
    expect(canonicalIp('2001:DB8:0:0:1:0:0:1')).toBe('2001:db8::1:0:0:1');
    expect(canonicalIp('2001:db8:0:1:1:1:1:1')).toBe('2001:db8:0:1:1:1:1:1');
    expect(canonicalIp('0:0:0:0:0:0:0:0')).toBe('::');
    expect(canonicalIp('fe80:0:0:0:0:0:0:0')).toBe('fe80::');
    expect(canonicalIp('0:0:0:0:0:0:0:1')).toBe('::1');
    expect(canonicalIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalIp(' unknown ')).toBe('unknown');
  });
});

// ── Loopback canonicalisation ──────────────────────────────────────────

describe('canonicalLoopback (Req 8.5 dev-bypass support)', () => {
  it("normalises IPv4 loopback to '127.0.0.1'", () => {
    expect(canonicalLoopback('127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalLoopback('  127.0.0.1  ')).toBe('127.0.0.1');
  });

  it("normalises IPv6 loopback variants to '::1'", () => {
    expect(canonicalLoopback('::1')).toBe('::1');
    expect(canonicalLoopback('  ::1  ')).toBe('::1');
    expect(canonicalLoopback('::1'.toUpperCase())).toBe('::1');
    expect(canonicalLoopback('0:0:0:0:0:0:0:1')).toBe('::1');
    expect(canonicalLoopback('0000:0000:0000:0000:0000:0000:0000:0001')).toBe('::1');
  });

  it("folds IPv4-mapped IPv6 loopback to '127.0.0.1'", () => {
    expect(canonicalLoopback('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalLoopback('::FFFF:127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalLoopback('0:0:0:0:0:ffff:127.0.0.1')).toBe('127.0.0.1');
  });

  it('leaves non-loopback IPs unchanged (modulo trim)', () => {
    expect(canonicalLoopback('203.0.113.5')).toBe('203.0.113.5');
    expect(canonicalLoopback('  203.0.113.5  ')).toBe('203.0.113.5');
    expect(canonicalLoopback('2001:db8::1')).toBe('2001:db8::1');
    // Other 127/8 addresses are NOT remapped — only `127.0.0.1`
    // is the canonical loopback per Req 8.5.
    expect(canonicalLoopback('127.0.0.2')).toBe('127.0.0.2');
  });

  it('canonicalises loopback when surfaced by extractClientIp', async () => {
    // Workers/Node may surface IPv4-mapped IPv6 for a literal
    // loopback connection. The resolver must hand back '127.0.0.1'
    // so the dev-bypass in Req 8.5 sees the canonical form.
    const ip = await resolveIp({
      headers: {},
      env: {},
      remote: '::ffff:127.0.0.1',
    });
    expect(ip).toBe('127.0.0.1');
  });

  it('canonicalises loopback in CF-Connecting-IP', async () => {
    const ip = await resolveIp({
      headers: { 'CF-Connecting-IP': '0:0:0:0:0:0:0:1' },
      env: {},
      workers: true,
    });
    expect(ip).toBe('::1');
  });

  it('canonicalises loopback in X-Forwarded-For (when proxy trusted)', async () => {
    const ip = await resolveIp({
      headers: { 'X-Forwarded-For': '::ffff:127.0.0.1' },
      env: { LUMIBASE_TRUSTED_PROXIES: '10.0.0.0/8' },
      remote: '10.0.0.1',
    });
    expect(ip).toBe('127.0.0.1');
  });
});

// ── Trusted-proxy matching ─────────────────────────────────────────────

describe('isTrustedProxy', () => {
  it('returns false when the trusted list is undefined or empty', () => {
    expect(isTrustedProxy('10.0.0.1', undefined)).toBe(false);
    expect(isTrustedProxy('10.0.0.1', '')).toBe(false);
    expect(isTrustedProxy('10.0.0.1', '   ')).toBe(false);
  });

  it('matches literal IPv4 entries', () => {
    expect(isTrustedProxy('10.0.0.1', '10.0.0.1')).toBe(true);
    expect(isTrustedProxy('10.0.0.2', '10.0.0.1')).toBe(false);
  });

  it('matches literal IPv6 entries (case-insensitive)', () => {
    expect(isTrustedProxy('::1', '::1')).toBe(true);
    expect(isTrustedProxy('::1', '0:0:0:0:0:0:0:1')).toBe(true);
    expect(isTrustedProxy('2001:db8::1', '2001:DB8::1')).toBe(true);
    expect(isTrustedProxy('2001:db8::1', '2001:0db8:0000::0001')).toBe(true);
  });

  it('matches literals across the IPv4-mapped form, both ways', () => {
    expect(isTrustedProxy('::ffff:172.18.0.5', '172.18.0.5')).toBe(true);
    expect(isTrustedProxy('172.18.0.5', '::ffff:172.18.0.5')).toBe(true);
    expect(isTrustedProxy('::ffff:172.18.0.6', '172.18.0.5')).toBe(false);
  });

  it('matches an IPv4-mapped CIDR against IPv4 peers', () => {
    expect(isTrustedProxy('10.1.2.3', '::ffff:10.0.0.0/104')).toBe(true);
    expect(isTrustedProxy('11.1.2.3', '::ffff:10.0.0.0/104')).toBe(false);
  });

  it('CIDR edge cases: /31, /127, non-byte-aligned prefixes', () => {
    expect(isTrustedProxy('10.0.0.1', '10.0.0.0/31')).toBe(true);
    expect(isTrustedProxy('10.0.0.2', '10.0.0.0/31')).toBe(false);
    expect(isTrustedProxy('172.31.255.255', '172.16.0.0/12')).toBe(true);
    expect(isTrustedProxy('172.32.0.0', '172.16.0.0/12')).toBe(false);
    expect(isTrustedProxy('2001:db8::1', '2001:db8::/127')).toBe(true);
    expect(isTrustedProxy('2001:db8::2', '2001:db8::/127')).toBe(false);
  });

  it('matches CIDR blocks (IPv4)', () => {
    expect(isTrustedProxy('10.99.42.7', '10.0.0.0/8')).toBe(true);
    expect(isTrustedProxy('11.0.0.1', '10.0.0.0/8')).toBe(false);
    expect(isTrustedProxy('192.168.1.5', '192.168.0.0/16')).toBe(true);
    expect(isTrustedProxy('192.169.1.5', '192.168.0.0/16')).toBe(false);
  });

  it('matches /32 IPv4 CIDR exactly like a literal', () => {
    expect(isTrustedProxy('10.0.0.1', '10.0.0.1/32')).toBe(true);
    expect(isTrustedProxy('10.0.0.2', '10.0.0.1/32')).toBe(false);
  });

  it('matches CIDR blocks (IPv6)', () => {
    expect(isTrustedProxy('2001:db8::1', '2001:db8::/32')).toBe(true);
    expect(isTrustedProxy('2001:db9::1', '2001:db8::/32')).toBe(false);
  });

  it('treats CIDR /0 as match-all of the same family', () => {
    expect(isTrustedProxy('203.0.113.5', '0.0.0.0/0')).toBe(true);
    expect(isTrustedProxy('2001:db8::1', '::/0')).toBe(true);
    // Cross-family /0 must not match.
    expect(isTrustedProxy('203.0.113.5', '::/0')).toBe(false);
  });

  it('skips invalid CIDR or IP entries without throwing', () => {
    expect(isTrustedProxy('10.0.0.1', 'not-an-ip')).toBe(false);
    expect(isTrustedProxy('10.0.0.1', '10.0.0.0/abc')).toBe(false);
    expect(isTrustedProxy('10.0.0.1', '10.0.0.0/-3')).toBe(false);
    expect(isTrustedProxy('10.0.0.1', '10.0.0.0/40')).toBe(false);
    // Lenient parseInt used to accept these as /8.
    expect(isTrustedProxy('10.0.0.1', '10.0.0.0/8abc')).toBe(false);
    expect(isTrustedProxy('10.0.0.1', '10.0.0.0/ 8')).toBe(false);
    expect(isTrustedProxy('10.0.0.1', '10.0.0.0/')).toBe(false);
    expect(isTrustedProxy('10.0.0.1', '10.0.0.0/8.0')).toBe(false);
    // A typo entry shouldn't poison subsequent valid entries.
    expect(isTrustedProxy('10.0.0.1', 'bad, 10.0.0.0/8')).toBe(true);
  });

  it('does not cross-match IPv4 vs IPv6 CIDRs', () => {
    expect(isTrustedProxy('10.0.0.1', '2001:db8::/32')).toBe(false);
    expect(isTrustedProxy('2001:db8::1', '10.0.0.0/8')).toBe(false);
  });

  it('honours whitespace around CSV entries', () => {
    expect(isTrustedProxy('10.0.0.1', '  10.0.0.0/8  , 192.168.0.0/16 ')).toBe(true);
    expect(isTrustedProxy('192.168.42.1', '  10.0.0.0/8  , 192.168.0.0/16 ')).toBe(true);
  });
});

describe('parseTrustedProxies warnings', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetTrustedProxyWarnings();
  });

  it('warns once per malformed entry and once per /0 entry', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    resetTrustedProxyWarnings();
    parseTrustedProxies('10.0.0.0/8abc, nope, 0.0.0.0/0, 10.0.0.0/8');
    parseTrustedProxies('10.0.0.0/8abc, nope, 0.0.0.0/0, 10.0.0.0/8');
    expect(warn).toHaveBeenCalledTimes(3);
    const text = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(text).toContain('10.0.0.0/8abc');
    expect(text).toContain('nope');
    expect(text).toContain('0.0.0.0/0');
  });

  it('keeps valid entries and drops malformed ones', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseTrustedProxies('bad, 10.0.0.0/8, 10.0.0.0/8abc')).toHaveLength(1);
  });
});

// ── parseIpToBytes (sanity for trust matching) ─────────────────────────

describe('parseIpToBytes', () => {
  it('parses dotted IPv4', () => {
    expect(parseIpToBytes('10.0.0.1')).toEqual(new Uint8Array([10, 0, 0, 1]));
    expect(parseIpToBytes('255.255.255.255')).toEqual(
      new Uint8Array([255, 255, 255, 255]),
    );
  });

  it('rejects malformed IPv4', () => {
    expect(parseIpToBytes('10.0.0')).toBeNull();
    expect(parseIpToBytes('10.0.0.1.5')).toBeNull();
    expect(parseIpToBytes('256.0.0.1')).toBeNull();
    expect(parseIpToBytes('10.0.0.a')).toBeNull();
  });

  it('parses compressed IPv6', () => {
    const bytes = parseIpToBytes('::1');
    expect(bytes).not.toBeNull();
    expect(bytes!.length).toBe(16);
    expect(bytes![15]).toBe(1);
  });

  it('parses full IPv6', () => {
    const bytes = parseIpToBytes('2001:0db8:0000:0000:0000:0000:0000:0001');
    expect(bytes).not.toBeNull();
    expect(bytes![0]).toBe(0x20);
    expect(bytes![1]).toBe(0x01);
    expect(bytes![15]).toBe(0x01);
  });

  it('folds IPv4-mapped IPv6 into 4 bytes', () => {
    expect(parseIpToBytes('::ffff:10.0.0.1')).toEqual(
      new Uint8Array([10, 0, 0, 1]),
    );
  });

  it('rejects multiple `::` runs', () => {
    expect(parseIpToBytes('1::2::3')).toBeNull();
  });

  it('strips IPv6 zone identifiers', () => {
    const bytes = parseIpToBytes('fe80::1%eth0');
    expect(bytes).not.toBeNull();
    expect(bytes![15]).toBe(1);
  });

  it('returns null for blank or non-IP strings', () => {
    expect(parseIpToBytes('')).toBeNull();
    expect(parseIpToBytes('   ')).toBeNull();
    expect(parseIpToBytes('hello')).toBeNull();
  });
});

// ── Direct context probe (no full Hono fetch) ──────────────────────────

describe('extractClientIp via direct Context (no fetch round-trip)', () => {
  it('returns the CF header when called against a synthetic Workers context', () => {
    const c = buildContext({
      headers: { 'CF-Connecting-IP': '203.0.113.5' },
      env: {},
    });
    expect(extractClientIp(c, { getSocketPeer: () => null })).toBe('203.0.113.5');
  });

  it("getRemoteAddress returning null means a Node socket with no peer, not Workers", () => {
    const c = buildContext({
      headers: { 'CF-Connecting-IP': '203.0.113.5' },
      env: {},
    });
    expect(extractClientIp(c, { getRemoteAddress: () => null })).toBe('unknown');
  });

  it('does not throw when c.env is missing entirely', () => {
    const c = {
      req: { header: () => undefined },
    } as unknown as Context<AppEnv>;
    expect(() => extractClientIp(c, { getRemoteAddress: () => '10.0.0.1' })).not.toThrow();
    expect(extractClientIp(c, { getRemoteAddress: () => '10.0.0.1' })).toBe('10.0.0.1');
  });

  it('consults getRemoteAddress once, since the peer decides header trust (B160)', () => {
    let calls = 0;
    const c = buildContext({
      headers: { 'CF-Connecting-IP': '203.0.113.5' },
      env: {},
    });
    const ip = extractClientIp(c, {
      getRemoteAddress: () => {
        calls++;
        return '10.0.0.1';
      },
    });
    // 10.0.0.1 is not in LUMIBASE_TRUSTED_PROXIES, so the header is
    // client-supplied and the socket peer wins.
    expect(ip).toBe('10.0.0.1');
    expect(calls).toBe(1);
  });

  it('treats missing options as "no remote info"', () => {
    const c = buildContext({
      headers: { 'X-Forwarded-For': '203.0.113.5' },
      env: { LUMIBASE_TRUSTED_PROXIES: '10.0.0.0/8' },
    });
    // No remote → can't trust the proxy → XFF ignored → fallback to
    // 'unknown' (Req 8.4).
    expect(extractClientIp(c)).toBe('unknown');
  });
});

// ── Node runtime: socket address from @hono/node-server bindings (B160) ──

describe('extractClientIp — Node socket remote address (B160)', () => {
  /** `serve.ts` merges `{ incoming, outgoing }` from `@hono/node-server` into `c.env`. */
  function nodeEnv(remoteAddress: string | undefined, extra: Record<string, unknown> = {}) {
    return { ...extra, incoming: { socket: { remoteAddress } }, outgoing: {} };
  }

  it('uses the socket peer when no resolver is passed', () => {
    const c = buildContext({ headers: {}, env: nodeEnv('198.51.100.9') });
    expect(extractClientIp(c)).toBe('198.51.100.9');
  });

  it('canonicalises an IPv4-mapped socket peer', () => {
    const c = buildContext({ headers: {}, env: nodeEnv('::ffff:127.0.0.1') });
    expect(extractClientIp(c)).toBe('127.0.0.1');
  });

  it('ignores X-Forwarded-For and CF-Connecting-IP without LUMIBASE_TRUSTED_PROXIES', () => {
    const c = buildContext({
      headers: { 'X-Forwarded-For': '203.0.113.5', 'CF-Connecting-IP': '203.0.113.6' },
      env: nodeEnv('198.51.100.9'),
    });
    expect(extractClientIp(c)).toBe('198.51.100.9');
  });

  it('honours X-Forwarded-For when the socket peer is a trusted proxy', () => {
    const c = buildContext({
      headers: { 'X-Forwarded-For': '203.0.113.5, 10.0.0.3' },
      env: nodeEnv('10.0.0.3', { LUMIBASE_TRUSTED_PROXIES: '10.0.0.0/8' }),
    });
    expect(extractClientIp(c)).toBe('203.0.113.5');
  });

  it("stays 'unknown' when the bindings carry no socket address", () => {
    const c = buildContext({ headers: {}, env: nodeEnv(undefined) });
    expect(extractClientIp(c)).toBe('unknown');
  });

  it('lets an explicit resolver override the bindings', () => {
    const c = buildContext({ headers: {}, env: nodeEnv('198.51.100.9') });
    expect(extractClientIp(c, { getRemoteAddress: () => '198.51.100.10' })).toBe('198.51.100.10');
  });
});
