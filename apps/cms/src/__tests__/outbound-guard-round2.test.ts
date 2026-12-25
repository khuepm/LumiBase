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

describe('redirect header policy (strict origin, as fetch)', () => {
  it.each([
    ['https://example.com/start', 'https://example.com/next', 'same origin'],
    ['https://example.com/start', 'https://EXAMPLE.com:443/next', 'same origin, default port spelled out'],
    ['http://93.184.216.34/start', 'http://93.184.216.34/next', 'same IP origin'],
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
    // Round 3: no "same site" widening; any scheme, host or port change is cross-origin.
    ['http://93.184.216.34/start', 'https://93.184.216.34/next', 'same host, http -> https'],
    ['https://example.com/start', 'https://www.example.com/next', 'apex -> www'],
    ['https://www.example.com/start', 'https://example.com/next', 'www -> apex'],
    ['http://example.com/start', 'https://www.example.com/next', 'apex http -> www https'],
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

describe('round 3: more never-listable metadata addresses, with their embedded forms', () => {
  const wide = parseOutboundAllowlist('0.0.0.0/0 ::/0');
  it.each([
    '169.254.170.23', // EKS Pod Identity agent
    '192.0.0.192', // Oracle Cloud metadata
    'fd00:ec2::23', // EKS Pod Identity agent over IPv6
    'fd20:ce::254', // GCP metadata over IPv6
    'FD20:00CE:0:0:0:0:0:0254', // another spelling
    '::ffff:169.254.170.23', // IPv4-mapped
    '::ffff:c000:c0', // IPv4-mapped 192.0.0.192, hex
    '::ffff:0:a9fe:aa17', // SIIT
    '::a9fe:aa17', // IPv4-compatible
    '64:ff9b::c000:c0', // well-known NAT64 /96
    '64:ff9b:1::a9fe:aa17', // local-use NAT64 64:ff9b:1::/48, /96 layout
    '64:ff9b:1:a9fe:aa:1700::', // local-use NAT64, /48 layout (u-octet at bits 64-71)
    '64:ff9b:1:c0:0:c0::', // local-use NAT64, /56 layout of 192.0.0.192
    '64:ff9b:1:0:c0:0:c000:0', // local-use NAT64, /64 layout of 192.0.0.192
    '2002:c000:c0::1', // 6to4
    '2001:0:a9fe:aa17::1', // Teredo server 169.254.170.23
    '2001:0:4136:e378:8000:63bf:3fff:ff3f', // Teredo client 192.0.0.192 (obfuscated: c000:00c0 xor ffff:ffff)
    // The round-2 entries keep their Teredo and local-use NAT64 forms too.
    '2001:0:a9fe:a9fe::1', // Teredo server 169.254.169.254
    '64:ff9b:1::a9fe:a9fe', // local-use NAT64 of 169.254.169.254
  ])('refuses %s even with 0.0.0.0/0 and ::/0 allowlisted', async (ip) => {
    expect(isBlockedOutboundAddress(ip, undefined, wide)).toBe(true);
    const literal = ip.includes(':') ? `[${ip}]` : ip;
    expect(validateOutboundUrl(`http://${literal}/`, { allowPrivateHosts: wide }).allowed).toBe(false);
    const viaDns = await resolveAndValidateOutboundUrl('https://n.example/', { resolve: async () => [ip], allowPrivateHosts: wide });
    expect(viaDns.allowed).toBe(false);
  });

  it.each(['169.254.170.24', 'fd00:ec2::24', 'fd20:ce::253', '192.0.0.193', '64:ff9b:1::a9fe:aa18', '2001:0:a9fe:aa18::1'])(
    'positive control: the neighbour %s is opened by the allowlist',
    (ip) => {
      expect(isBlockedOutboundAddress(ip, undefined, wide)).toBe(false);
    },
  );
});

describe('round 3: allowlist entries that can never take effect, or are ambiguous, fail the start', () => {
  it.each([
    '169.254.169.254', // never-listable
    '169.254.169.254/32',
    '169.254.170.2',
    '168.63.129.16',
    '100.100.100.200',
    'fd00:ec2::254',
    'fd00:ec2:0:0:0:0:0:254/128',
    '169.254.170.23',
    'fd20:ce::254',
    '192.0.0.192',
    '::ffff:169.254.169.254', // an embedded form of one
    'metadata.google.internal',
    'METADATA.GOOGLE.INTERNAL.',
    '010.0.0.1', // the URL parser reads 010 as octal 8
    '10.0.0.01',
    '010.0.0.0/8',
    '::ffff:010.0.0.1',
    '10.0.0.0/08', // leading-zero prefix length
    'fd00::/08',
    'fe80::1%eth0', // zone id
    'fe80::%1/64',
  ])('rejects %s', (entry) => {
    expect(() => parseOutboundAllowlist(entry)).toThrow(/OUTBOUND_ALLOW_PRIVATE_HOSTS/);
  });

  it('positive control: ranges that contain a metadata address, and 0 / 0.0.0.0/0, still parse', () => {
    const allow = parseOutboundAllowlist('169.254.0.0/16 fd00::/8 0.0.0.0/0 10.0.0.0/8 *.google.internal 10.0.0.0 ::/0');
    expect(allow.cidrs).toHaveLength(6);
    expect(allow.suffixes).toEqual(['.google.internal']);
  });
});

describe('final review: the leading-zero octet rule applies to IPv4 only', () => {
  it.each([
    'fd00::0001',
    'fd00::01',
    '2001:db8::0000/128',
    'fd00:0000:0000:0000:0000:0000:0000:0001',
    'fd00:0db8::/32',
    '::ffff:10.0.0.1',
  ])('valid IPv6 %s parses', (entry) => {
    expect(parseOutboundAllowlist(entry).cidrs).toHaveLength(1);
  });

  it.each(['010.0.0.1', '::ffff:010.0.0.1', 'fd00::10.00.0.1'])('a leading-zero IPv4 octet %s still fails the start', (entry) => {
    expect(() => parseOutboundAllowlist(entry)).toThrow(/OUTBOUND_ALLOW_PRIVATE_HOSTS/);
  });
});
