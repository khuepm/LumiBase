import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { serve } from '@hono/node-server';
import type { AddressInfo } from 'node:net';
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
let base = '';
let trustedProxies: string | undefined;

beforeAll(async () => {
  const app = new Hono<AppEnv>();
  app.use('*', withAuditContext());
  app.get('/ip', (c) => c.json({ ip: c.get('ip') ?? null }));

  await new Promise<void>((resolve) => {
    server = serve(
      {
        fetch: (request, nodeBindings) =>
          app.fetch(request, {
            ...(trustedProxies ? { LUMIBASE_TRUSTED_PROXIES: trustedProxies } : {}),
            ...nodeBindings,
          } as unknown as Bindings),
        port: 0,
        hostname: '127.0.0.1',
      },
      (info: AddressInfo) => {
        base = `http://127.0.0.1:${info.port}`;
        resolve();
      },
    );
  });
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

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
});
