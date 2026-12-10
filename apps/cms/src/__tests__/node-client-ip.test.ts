import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
import { request as httpRequest } from 'node:http';
import { createServer } from 'node:net';
import { Hono } from 'hono';

import type { AppEnv, Bindings } from '../env';
import { withAuditContext } from '../middleware/audit-context';

/**
 * B160 end to end: on the Docker/Node runtime the client IP must come from
 * the TCP socket that `@hono/node-server` accepted, not from headers the
 * client can write. Before the fix nothing passed the socket address to
 * `extractClientIp`, so every request without `CF-Connecting-IP` resolved
 * to `'unknown'` and every per-IP limiter shared one bucket.
 *
 * The fetch wrapper mirrors `serve.ts`: process env merged with the
 * `{ incoming, outgoing }` bindings the Node adapter passes.
 */

let server: ReturnType<typeof serve>;
let defaultHostServer: ReturnType<typeof serve>;
let base = '';
let defaultHostPort = 0;
let trustedProxies: string | undefined;

function startServer(hostname: string | undefined): Promise<[ReturnType<typeof serve>, number]> {
  const app = new Hono<AppEnv>();
  app.use('*', withAuditContext());
  app.get('/ip', (c) => c.json({ ip: c.get('ip') ?? null }));
  return new Promise((resolve) => {
    const s = serve(
      {
        fetch: (request, nodeBindings) =>
          app.fetch(request, {
            ...(trustedProxies ? { LUMIBASE_TRUSTED_PROXIES: trustedProxies } : {}),
            ...nodeBindings,
          } as unknown as Bindings),
        port: 0,
        ...(hostname ? { hostname } : {}),
      },
      (info: AddressInfo) => resolve([s, info.port]),
    );
  });
}

beforeAll(async () => {
  const [s, port] = await startServer('127.0.0.1');
  server = s;
  base = `http://127.0.0.1:${port}`;
  // Like serve.ts: no hostname, so Node listens on `::` (dual stack) where
  // IPv6 is available and IPv4 clients show up as `::ffff:a.b.c.d`.
  [defaultHostServer, defaultHostPort] = await startServer(undefined);
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await new Promise<void>((resolve) => defaultHostServer.close(() => resolve()));
});

/** Request from a non-default loopback source (127.0.0.2) so the peer is
 * not canonicalised away as the loopback address. */
function ipFromSecondaryLoopback(headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { host: '127.0.0.2', port: defaultHostPort, path: '/ip', localAddress: '127.0.0.2', headers },
      (res) => {
        let body = '';
        res.on('data', (chunk: Buffer) => (body += chunk.toString()));
        res.on('end', () => resolve((JSON.parse(body) as { ip: string }).ip));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

async function ipFor(headers: Record<string, string> = {}): Promise<string> {
  const res = await fetch(`${base}/ip`, { headers });
  return ((await res.json()) as { ip: string }).ip;
}

describe('client IP on the Node runtime (B160)', () => {
  it('resolves the socket peer instead of "unknown"', async () => {
    trustedProxies = undefined;
    expect(await ipFor()).toBe('127.0.0.1');
  });

  it('ignores client-supplied X-Forwarded-For / CF-Connecting-IP by default', async () => {
    trustedProxies = undefined;
    expect(await ipFor({ 'x-forwarded-for': '203.0.113.5' })).toBe('127.0.0.1');
    expect(await ipFor({ 'cf-connecting-ip': '203.0.113.6' })).toBe('127.0.0.1');
  });

  it('honours X-Forwarded-For only when the peer is in LUMIBASE_TRUSTED_PROXIES', async () => {
    trustedProxies = '127.0.0.1';
    expect(await ipFor({ 'x-forwarded-for': '203.0.113.5' })).toBe('203.0.113.5');
  });

  it('takes the right-most XFF entry, not the client-written left one (#1119 review 1)', async () => {
    trustedProxies = '127.0.0.1';
    expect(await ipFor({ 'x-forwarded-for': '6.6.6.6, 203.0.113.9' })).toBe('203.0.113.9');
  });

  it('ignores CF-Connecting-IP even from a trusted peer (#1119 review 2)', async () => {
    trustedProxies = '127.0.0.1';
    expect(await ipFor({ 'cf-connecting-ip': '6.6.6.6', 'x-forwarded-for': '203.0.113.9' })).toBe(
      '203.0.113.9',
    );
    expect(await ipFor({ 'cf-connecting-ip': '6.6.6.6' })).toBe('127.0.0.1');
  });
});

/** Linux routes all of 127/8 to loopback; macOS only has 127.0.0.1 unless an
 * alias is added (`ifconfig lo0 alias 127.0.0.2`), so probe instead of failing. */
async function canBind(address: string): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = createServer();
    probe.once('error', () => resolve(false));
    probe.listen(0, address, () => probe.close(() => resolve(true)));
  });
}
const hasSecondaryLoopback = await canBind('127.0.0.2');

describe.skipIf(!hasSecondaryLoopback)('client IP on the default (dual-stack) listener, as in serve.ts', () => {
  it('keys an IPv4 client as dotted IPv4 even when Node reports ::ffff:a.b.c.d', async () => {
    trustedProxies = undefined;
    expect(await ipFromSecondaryLoopback({ 'x-forwarded-for': '203.0.113.5' })).toBe('127.0.0.2');
  });

  it('a bare IPv4 literal in LUMIBASE_TRUSTED_PROXIES matches the peer (#1119 review)', async () => {
    trustedProxies = '127.0.0.2';
    expect(await ipFromSecondaryLoopback({ 'x-forwarded-for': '6.6.6.6, 203.0.113.5' })).toBe(
      '203.0.113.5',
    );
  });
});
