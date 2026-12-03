import { describe, expect, it, vi } from 'vitest';
import {
  BundleFetchError,
  bundleFetchPolicyFromEnv,
  detectArchive,
  fetchBundle,
  hostMatches,
  type BundleFetchErrorCode,
  type BundleFetchPolicy,
  type BundleTransport,
} from '../bundle-fetch';
import { isPublicIpAddress } from '../bundle-ip';
import { publicOnlyLookup } from '../bundle-fetch-node';

/**
 * #647 — hardened bundle download. One test per attack case; the transport and
 * DNS are injected so nothing here touches the network.
 */

const JS = 'application/javascript';
const body = (text: string) => new TextEncoder().encode(text);

const POLICY: BundleFetchPolicy = { allowedHosts: null, maxBytes: 1024, timeoutMs: 500, maxRedirects: 3 };

/** A transport that answers from a route table, recording every URL it was asked for. */
function routes(table: Record<string, () => Response>): BundleTransport & { calls: string[] } {
  const calls: string[] = [];
  const t = (async (url: URL) => {
    calls.push(url.toString());
    const make = table[url.toString()];
    if (!make) return new Response('nope', { status: 404, headers: { 'content-type': 'text/plain' } });
    return make();
  }) as unknown as BundleTransport & { calls: string[] };
  t.calls = calls;
  return t;
}

const ok = (text = 'export default 1;', type = JS) => () =>
  new Response(body(text), { status: 200, headers: { 'content-type': type } });
const redirect = (to: string, status = 302) => () => new Response(null, { status, headers: { location: to } });

async function codeOf(p: Promise<unknown>): Promise<BundleFetchErrorCode | 'resolved'> {
  try {
    await p;
    return 'resolved';
  } catch (err) {
    expect(err).toBeInstanceOf(BundleFetchError);
    return (err as BundleFetchError).code;
  }
}

const publicDns = async () => ['93.184.216.34'];

describe('fetchBundle — happy path', () => {
  it('downloads a JavaScript bundle', async () => {
    const t = routes({ 'https://cdn.example.com/a.js': ok('export default 42;') });
    const res = await fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: publicDns });
    expect(new TextDecoder().decode(res.bytes)).toBe('export default 42;');
    expect(res.redirects).toBe(0);
  });

  it('follows a GitHub-style release redirect to another public host', async () => {
    const t = routes({
      'https://github.com/acme/ext/releases/download/v1.0.0/ext.js': redirect('https://objects.githubusercontent.com/x/ext.js'),
      'https://objects.githubusercontent.com/x/ext.js': ok('export default 1;', 'application/octet-stream'),
    });
    const res = await fetchBundle('https://github.com/acme/ext/releases/download/v1.0.0/ext.js', {
      policy: { ...POLICY, allowedHosts: ['github.com', 'objects.githubusercontent.com'] },
      transport: t,
      resolve: publicDns,
    });
    expect(res.redirects).toBe(1);
    expect(res.finalUrl).toBe('https://objects.githubusercontent.com/x/ext.js');
  });

  it('accepts content-type parameters', async () => {
    const t = routes({ 'https://cdn.example.com/a.js': ok('x', 'text/javascript; charset=utf-8') });
    await expect(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: null })).resolves.toBeTruthy();
  });
});

describe('fetchBundle — scheme, port, credentials', () => {
  it.each([
    ['http://cdn.example.com/a.js', 'BUNDLE_URL_NOT_HTTPS'],
    ['ftp://cdn.example.com/a.js', 'BUNDLE_URL_NOT_HTTPS'],
    ['file:///etc/passwd', 'BUNDLE_URL_NOT_HTTPS'],
    ['data:text/javascript,export%20default%201', 'BUNDLE_URL_NOT_HTTPS'],
    ['https://user:pw@cdn.example.com/a.js', 'BUNDLE_URL_INVALID'],
    ['https://cdn.example.com:8443/a.js', 'BUNDLE_URL_INVALID'],
    ['not a url', 'BUNDLE_URL_INVALID'],
  ] as const)('%s → %s, before any request', async (url, code) => {
    const t = routes({});
    expect(await codeOf(fetchBundle(url, { policy: POLICY, transport: t, resolve: publicDns }))).toBe(code);
    expect(t.calls).toEqual([]);
  });
});

describe('fetchBundle — SSRF on the literal URL', () => {
  it.each([
    'https://127.0.0.1/a.js',
    'https://127.1/a.js',
    'https://2130706433/a.js',
    'https://0x7f000001/a.js',
    'https://10.0.0.5/a.js',
    'https://172.20.1.1/a.js',
    'https://192.168.1.1/a.js',
    'https://169.254.169.254/latest/meta-data',
    'https://100.100.100.200/latest/meta-data',
    'https://100.64.0.1/a.js',
    'https://0.0.0.0/a.js',
    'https://[::1]/a.js',
    'https://[::ffff:169.254.169.254]/a.js',
    'https://[::ffff:7f00:1]/a.js',
    'https://[fd00::1]/a.js',
    'https://[fe80::1]/a.js',
    'https://[64:ff9b::a9fe:a9fe]/a.js',
    'https://[2002:a9fe:a9fe::1]/a.js',
    'https://localhost/a.js',
    'https://foo.localhost/a.js',
    'https://metadata.google.internal/computeMetadata/v1/',
    'https://intranet/a.js',
    'https://printer.local/a.js',
  ])('%s is refused without a request', async (url) => {
    const t = routes({});
    expect(await codeOf(fetchBundle(url, { policy: POLICY, transport: t, resolve: publicDns }))).toBe('BUNDLE_SSRF_BLOCKED');
    expect(t.calls).toEqual([]);
  });
});

describe('fetchBundle — SSRF after DNS resolution', () => {
  it.each(['169.254.169.254', '10.1.2.3', '127.0.0.1', '::1', 'fd12::1', '::ffff:10.0.0.1'])(
    'a public name resolving to %s is refused before connecting',
    async (ip) => {
      const t = routes({ 'https://rebind.example.com/a.js': ok() });
      const code = await codeOf(
        fetchBundle('https://rebind.example.com/a.js', { policy: POLICY, transport: t, resolve: async () => ['93.184.216.34', ip] }),
      );
      expect(code).toBe('BUNDLE_SSRF_BLOCKED');
      expect(t.calls).toEqual([]);
    },
  );

  it('connect-time lookup (Node transport) refuses a rebinding answer', async () => {
    let answer = '93.184.216.34';
    const dnsLookup = vi.fn((_h: string, _o: unknown, cb: (e: null, a: { address: string; family: number }[]) => void) =>
      cb(null, [{ address: answer, family: answer.includes(':') ? 6 : 4 }]),
    );
    const lookup = publicOnlyLookup(dnsLookup as never);
    const first = await new Promise<[unknown, unknown]>((r) => lookup('rebind.example.com', {}, (e, a) => r([e, a])));
    expect(first).toEqual([null, '93.184.216.34']);
    answer = '169.254.169.254'; // TTL 0: the second answer differs
    const second = await new Promise<[unknown, unknown]>((r) => lookup('rebind.example.com', { all: true }, (e, a) => r([e, a])));
    expect(second[0]).toBeInstanceOf(BundleFetchError);
    expect((second[0] as BundleFetchError).code).toBe('BUNDLE_SSRF_BLOCKED');
    expect(second[1]).toEqual([]);
  });
});

describe('fetchBundle — redirects', () => {
  it('re-validates every hop: a redirect to the metadata endpoint is refused', async () => {
    const t = routes({ 'https://cdn.example.com/a.js': redirect('https://169.254.169.254/latest/meta-data') });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: publicDns }))).toBe(
      'BUNDLE_SSRF_BLOCKED',
    );
    expect(t.calls).toEqual(['https://cdn.example.com/a.js']);
  });

  it('a redirect to a name that resolves privately is refused', async () => {
    const t = routes({
      'https://cdn.example.com/a.js': redirect('https://internal.example.net/a.js'),
      'https://internal.example.net/a.js': ok(),
    });
    const resolve = async (h: string) => (h === 'internal.example.net' ? ['10.0.0.8'] : ['93.184.216.34']);
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve }))).toBe('BUNDLE_SSRF_BLOCKED');
    expect(t.calls).toEqual(['https://cdn.example.com/a.js']);
  });

  it('an HTTPS → HTTP downgrade is refused', async () => {
    const t = routes({ 'https://cdn.example.com/a.js': redirect('http://cdn.example.com/a.js', 301) });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: publicDns }))).toBe(
      'BUNDLE_URL_NOT_HTTPS',
    );
  });

  it('a redirect off the allowlist is refused', async () => {
    const t = routes({ 'https://cdn.example.com/a.js': redirect('https://evil.example.org/a.js') });
    const code = await codeOf(
      fetchBundle('https://cdn.example.com/a.js', {
        policy: { ...POLICY, allowedHosts: ['cdn.example.com'] },
        transport: t,
        resolve: publicDns,
      }),
    );
    expect(code).toBe('BUNDLE_HOST_NOT_ALLOWED');
    expect(t.calls).toEqual(['https://cdn.example.com/a.js']);
  });

  it('more than maxRedirects hops is refused', async () => {
    const t = routes({
      'https://a.example.com/x': redirect('https://a.example.com/1'),
      'https://a.example.com/1': redirect('https://a.example.com/2'),
      'https://a.example.com/2': redirect('https://a.example.com/3'),
      'https://a.example.com/3': redirect('https://a.example.com/4'),
      'https://a.example.com/4': ok(),
    });
    expect(await codeOf(fetchBundle('https://a.example.com/x', { policy: POLICY, transport: t, resolve: publicDns }))).toBe(
      'BUNDLE_TOO_MANY_REDIRECTS',
    );
    expect(t.calls).toHaveLength(4);
  });

  it('a redirect loop ends at the hop limit', async () => {
    const t = routes({ 'https://a.example.com/x': redirect('/x') });
    expect(await codeOf(fetchBundle('https://a.example.com/x', { policy: POLICY, transport: t, resolve: publicDns }))).toBe(
      'BUNDLE_TOO_MANY_REDIRECTS',
    );
  });

  it('a transport that followed a redirect by itself is not trusted', async () => {
    const t: BundleTransport = async () => {
      const res = new Response('x', { status: 200, headers: { 'content-type': JS } });
      Object.defineProperty(res, 'redirected', { value: true });
      return res;
    };
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: publicDns }))).toBe(
      'BUNDLE_SSRF_BLOCKED',
    );
  });
});

describe('fetchBundle — allowlist', () => {
  it('matches exact hosts and *.suffix patterns', () => {
    expect(hostMatches('cdn.example.com', 'cdn.example.com')).toBe(true);
    expect(hostMatches('a.cdn.example.com', '*.example.com')).toBe(true);
    expect(hostMatches('example.com', '*.example.com')).toBe(false);
    expect(hostMatches('evilexample.com', '*.example.com')).toBe(false);
    expect(hostMatches('cdn.example.com.evil.io', 'cdn.example.com')).toBe(false);
  });

  it('refuses an unlisted first URL', async () => {
    const t = routes({});
    const code = await codeOf(
      fetchBundle('https://evil.example.org/a.js', { policy: { ...POLICY, allowedHosts: ['*.example.com'] }, transport: t, resolve: publicDns }),
    );
    expect(code).toBe('BUNDLE_HOST_NOT_ALLOWED');
    expect(t.calls).toEqual([]);
  });

  it('reads LUMIBASE_EXT_BUNDLE_HOSTS / _MAX_BYTES / _TIMEOUT_MS with ceilings', () => {
    expect(bundleFetchPolicyFromEnv(undefined)).toMatchObject({ allowedHosts: null, maxBytes: 5 * 1024 * 1024, timeoutMs: 10_000, maxRedirects: 3 });
    const p = bundleFetchPolicyFromEnv({
      LUMIBASE_EXT_BUNDLE_HOSTS: ' CDN.Example.com , *.r2.dev ',
      LUMIBASE_EXT_BUNDLE_MAX_BYTES: '999999999',
      LUMIBASE_EXT_BUNDLE_TIMEOUT_MS: 'abc',
    });
    expect(p.allowedHosts).toEqual(['cdn.example.com', '*.r2.dev']);
    expect(p.maxBytes).toBe(25 * 1024 * 1024);
    expect(p.timeoutMs).toBe(10_000);
  });
});

describe('fetchBundle — size and time limits', () => {
  it('a declared Content-Length over the cap is refused without reading the body', async () => {
    const pulled = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ pull: (c) => { pulled(); c.enqueue(new Uint8Array(10)); } });
    const t: BundleTransport = async () =>
      new Response(stream, { status: 200, headers: { 'content-type': JS, 'content-length': '999999' } });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: null }))).toBe(
      'BUNDLE_TOO_LARGE',
    );
    expect(pulled.mock.calls.length).toBeLessThanOrEqual(1);
  });

  it('an endless body without Content-Length is cut off at the cap and the stream cancelled', async () => {
    let pulls = 0;
    const cancel = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull: (c) => { pulls += 1; c.enqueue(new Uint8Array(256)); },
      cancel,
    });
    const t: BundleTransport = async () => new Response(stream, { status: 200, headers: { 'content-type': JS } });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: null }))).toBe(
      'BUNDLE_TOO_LARGE',
    );
    // 1024-byte cap / 256-byte chunks: refused on the 5th chunk, not after reading everything.
    expect(pulls).toBeLessThan(10);
    expect(cancel).toHaveBeenCalled();
  });

  it('a lying Content-Length (small) does not lift the cap', async () => {
    const t: BundleTransport = async () =>
      new Response(new Uint8Array(4096), { status: 200, headers: { 'content-type': JS, 'content-length': '10' } });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: null }))).toBe(
      'BUNDLE_TOO_LARGE',
    );
  });

  it('a host that never answers hits the deadline', async () => {
    const t: BundleTransport = () => new Promise<Response>(() => undefined);
    const started = Date.now();
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: { ...POLICY, timeoutMs: 50 }, transport: t, resolve: null }))).toBe(
      'BUNDLE_TIMEOUT',
    );
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('a body that trickles forever (slowloris) hits the same deadline', async () => {
    const stream = new ReadableStream<Uint8Array>({ start: (c) => c.enqueue(new Uint8Array(1)) /* then nothing */ });
    const t: BundleTransport = async () => new Response(stream, { status: 200, headers: { 'content-type': JS } });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: { ...POLICY, timeoutMs: 50 }, transport: t, resolve: null }))).toBe(
      'BUNDLE_TIMEOUT',
    );
  });

  it('a host that is down is BUNDLE_UNREACHABLE; a 5xx is BUNDLE_UPSTREAM_STATUS', async () => {
    const down: BundleTransport = async () => { throw new TypeError('fetch failed'); };
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: down, resolve: null }))).toBe('BUNDLE_UNREACHABLE');
    const t5 = routes({ 'https://cdn.example.com/a.js': () => new Response('x', { status: 503, headers: { 'content-type': JS } }) });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t5, resolve: null }))).toBe('BUNDLE_UPSTREAM_STATUS');
  });
});

describe('fetchBundle — content checks', () => {
  it.each(['text/html', 'application/json', 'image/svg+xml', 'text/plain'])('Content-Type %s is refused', async (type) => {
    const t = routes({ 'https://cdn.example.com/a.js': ok('export default 1;', type) });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: null }))).toBe(
      'BUNDLE_CONTENT_TYPE',
    );
  });

  it('a missing Content-Type is refused', async () => {
    const t: BundleTransport = async () => {
      const res = new Response(body('x'), { status: 200 });
      res.headers.delete('content-type');
      return res;
    };
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: null }))).toBe(
      'BUNDLE_CONTENT_TYPE',
    );
  });

  it.each([
    ['zip', [0x50, 0x4b, 0x03, 0x04, 0, 0]],
    ['gzip', [0x1f, 0x8b, 0x08, 0]],
    ['xz', [0xfd, 0x37, 0x7a, 0x58, 0x5a, 0x00]],
    ['zstd', [0x28, 0xb5, 0x2f, 0xfd]],
  ])('a %s archive served as octet-stream is refused (no extraction path exists)', async (_kind, magic) => {
    const t = routes({
      'https://cdn.example.com/a.js': () =>
        new Response(new Uint8Array([...magic, ...new Array(64).fill(0)]), { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    });
    expect(await codeOf(fetchBundle('https://cdn.example.com/a.js', { policy: POLICY, transport: t, resolve: null }))).toBe(
      'BUNDLE_ARCHIVE_REFUSED',
    );
  });

  it('detects a POSIX tar (path-traversal / symlink entries never get extracted)', () => {
    const tar = new Uint8Array(512);
    tar.set(new TextEncoder().encode('../../etc/cron.d/x'), 0);
    tar.set(new TextEncoder().encode('ustar'), 257);
    expect(detectArchive(tar)).toBe('tar');
    expect(detectArchive(body('export default "PK";'))).toBeNull();
  });
});

describe('isPublicIpAddress', () => {
  it.each(['93.184.216.34', '8.8.8.8', '2606:4700::1111', '::ffff:8.8.8.8', '64:ff9b::808:808'])('%s is public', (ip) => {
    expect(isPublicIpAddress(ip)).toBe(true);
  });
  it.each([
    '0.0.0.0', '10.0.0.1', '100.64.0.1', '127.0.0.1', '169.254.169.254', '172.16.0.1', '172.31.255.255',
    '192.0.0.1', '192.168.0.1', '198.18.0.1', '224.0.0.1', '255.255.255.255',
    '::', '::1', '::ffff:127.0.0.1', '::ffff:a9fe:a9fe', '0:0:0:0:0:ffff:10.0.0.1', '::127.0.0.1',
    'fc00::1', 'fdff::1', 'fe80::1', 'fec0::1', 'ff02::1', '2001:db8::1', '2001::1', '2002:0a00:0001::1',
    '64:ff9b::7f00:1', '64:ff9b:1::1', '100::1', 'not-an-ip', '',
  ])('%s is not public', (ip) => {
    expect(isPublicIpAddress(ip)).toBe(false);
  });
});
