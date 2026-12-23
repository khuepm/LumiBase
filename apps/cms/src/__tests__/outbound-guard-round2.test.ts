import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  configureOutboundGuard,
  guardedFetch,
  isBlockedOutboundAddress,
  parseOutboundAllowlist,
  resolveAndValidateOutboundUrl,
  validateOutboundUrl,
} from '../services/ssrf-guard';

/**
 * Round-2 review findings on the SSRF guard: redirect header policy, metadata
 * addresses compared by bytes, the never-listable set (ECS, Azure wireserver)
 * and allowlist entries that must fail the start. Every `fetch` is a stub and
 * every resolver is fake; nothing leaves the process.
 */

afterEach(() => {
  configureOutboundGuard({});
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** `fetch` stub: `/start` redirects to `location`, everything else answers 200. Records each hop's headers. */
function redirectingFetch(location: string) {
  const hops: { url: string; headers: Headers }[] = [];
  const mock = vi.fn(async (url: string | URL, init?: RequestInit) => {
    hops.push({ url: String(url), headers: new Headers(init?.headers) });
    return new URL(String(url)).pathname === '/start'
      ? new Response(null, { status: 302, headers: { location } })
      : new Response('final', { status: 200 });
  });
  vi.stubGlobal('fetch', mock);
  return hops;
}

const CREDENTIALS = {
  authorization: 'Bearer s3cret',
  cookie: 'sid=1',
  'proxy-authorization': 'Basic eA==',
  'x-api-key': 'k',
  'x-signature': 'hmac',
  accept: 'application/json',
};

describe('redirect header policy', () => {
  it.each([
    ['http://93.184.216.34/start', 'https://93.184.216.34/next', 'same host, http -> https'],
    ['https://example.com/start', 'https://www.example.com/next', 'apex -> www'],
    ['https://www.example.com/start', 'https://example.com/next', 'www -> apex'],
    ['http://example.com/start', 'https://www.example.com/next', 'apex http -> www https'],
  ])('%s -> %s keeps every caller header (%s)', async (from, to) => {
    const hops = redirectingFetch(to);
    await guardedFetch(from, { headers: CREDENTIALS }, { resolve: null });
    expect(hops).toHaveLength(2);
    for (const [name, value] of Object.entries(CREDENTIALS)) expect(hops[1]!.headers.get(name)).toBe(value);
  });

  it.each([
    ['https://example.com/start', 'https://other.example/next', 'another host'],
    ['https://example.com/start', 'http://example.com/next', 'https -> http downgrade'],
    ['https://example.com/start', 'https://example.com:8443/next', 'another port'],
    ['https://www.example.com/start', 'https://api.example.com/next', 'sibling subdomain'],
  ])('%s -> %s strips Authorization, Cookie and Proxy-Authorization only (%s)', async (from, to) => {
    const hops = redirectingFetch(to);
    await guardedFetch(from, { headers: CREDENTIALS }, { resolve: null });
    const next = hops[1]!.headers;
    expect(next.get('authorization')).toBeNull();
    expect(next.get('cookie')).toBeNull();
    expect(next.get('proxy-authorization')).toBeNull();
    // As in native fetch, other caller headers follow the redirect.
    expect(next.get('x-api-key')).toBe('k');
    expect(next.get('x-signature')).toBe('hmac');
    expect(next.get('accept')).toBe('application/json');
  });
});

describe('metadata addresses are compared by bytes', () => {
  const allow = parseOutboundAllowlist('fd00::/8');
  it.each(['fd00:ec2:0:0:0:0:0:254', 'FD00:0EC2::0254', 'fd00:ec2:0::254'])('refuses %s with fd00::/8 allowlisted', async (ip) => {
    expect(isBlockedOutboundAddress(ip, undefined, allow)).toBe(true);
    const verdict = await resolveAndValidateOutboundUrl('https://inner.example/', { resolve: async () => [ip], allowPrivateHosts: allow });
    expect(verdict.allowed).toBe(false);
    const listedName = parseOutboundAllowlist('fd00::/8,inner.example');
    const listed = await resolveAndValidateOutboundUrl('https://inner.example/', { resolve: async () => [ip], allowPrivateHosts: listedName });
    expect(listed.allowed).toBe(false);
  });

  it('positive control: another fd00:: address is opened by the allowlist', () => {
    expect(isBlockedOutboundAddress('fd00:ec2::253', undefined, allow)).toBe(false);
  });
});

describe('never-listable addresses: ECS task metadata and Azure wireserver', () => {
  const wide = parseOutboundAllowlist('0.0.0.0/0 ::/0 169.254.0.0/16 168.63.0.0/16');
  it.each([
    '169.254.170.2', // ECS task metadata / credentials
    '168.63.129.16', // Azure wireserver
    '::ffff:169.254.170.2', // IPv4-mapped
    '::ffff:a83f:8110', // IPv4-mapped 168.63.129.16, hex
    '::ffff:0:a9fe:aa02', // SIIT
    '::a9fe:aa02', // IPv4-compatible
    '64:ff9b::a83f:8110', // NAT64
    '2002:a9fe:aa02::1', // 6to4 of 169.254.170.2
    '2002:a83f:8110::', // 6to4 of 168.63.129.16
  ])('refuses %s even with 0.0.0.0/0 and ::/0 allowlisted', async (ip) => {
    expect(isBlockedOutboundAddress(ip, undefined, wide)).toBe(true);
    expect(isBlockedOutboundAddress(ip)).toBe(true);
    const literal = ip.includes(':') ? `[${ip}]` : ip;
    expect(validateOutboundUrl(`http://${literal}/`, { allowPrivateHosts: wide }).allowed).toBe(false);
    const viaDns = await resolveAndValidateOutboundUrl('https://n.example/', { resolve: async () => [ip], allowPrivateHosts: wide });
    expect(viaDns.allowed).toBe(false);
  });
});

describe('allowlist entries that fail the start', () => {
  it.each(['1.2.3', '999.1.1.1', '1.2.3.4.5', '*.com', '*.local', '*.', '10.0.0.1/8', '192.168.1.0/16', 'fd00::1/8', '0x7f.1'])(
    'rejects %s',
    (entry) => {
      expect(() => parseOutboundAllowlist(entry)).toThrow(/OUTBOUND_ALLOW_PRIVATE_HOSTS/);
    },
  );

  it('positive control: valid entries still parse', () => {
    const allow = parseOutboundAllowlist('*.svc.cluster.local *.co.uk 10.0.0.0/8 192.168.1.0/24 fd00::/8 n8n my-host1 10.1.2.3');
    expect(allow.suffixes).toEqual(['.svc.cluster.local', '.co.uk']);
    expect(allow.cidrs).toHaveLength(4);
    expect([...allow.hosts]).toEqual(['n8n', 'my-host1']);
  });
});
