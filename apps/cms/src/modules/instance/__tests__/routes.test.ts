/**
 * Trust boundary of the instance plane (#1108), without a database: every
 * refusal below must happen before any database handle is touched.
 */
import { Hono } from 'hono';
import { MemoryRateLimiter } from '@lumibase/runtime';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../../env';
import { DEFAULT_INSTANCE_RATE_LIMIT, instanceRouter } from '../routes';

const TOKEN = 'instance-token-for-tests-0123456789abcdef';
const BODY = { organization: { slug: 'acme', name: 'Acme' }, site: { name: 'Acme' }, owner: { email: 'owner@example.test' } };

function harness(opts: { limiter?: unknown; dbTouched?: { count: number }; ip?: string | null } = {}) {
  const touched = opts.dbTouched ?? { count: 0 };
  const limiter = 'limiter' in opts ? opts.limiter : new MemoryRateLimiter();
  const consume = limiter ? vi.spyOn(limiter as MemoryRateLimiter, 'consume') : undefined;
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    const ip = 'ip' in opts ? opts.ip : '203.0.113.7';
    if (ip !== null && ip !== undefined) c.set('ip', ip);
    c.set('requestId', 'req_test');
    // Any attempt to resolve a connection is recorded: the gate must refuse first.
    const database = new Proxy({}, { get() { touched.count += 1; throw new Error('database touched'); } });
    c.set('runtime', { rateLimiter: limiter, database } as never);
    await next();
  });
  app.route('/api/v1/instance', instanceRouter);
  const call = (init: { method?: string; path?: string; token?: string | null; env?: Record<string, string | undefined>; headers?: Record<string, string>; body?: unknown } = {}) =>
    app.request(`/api/v1/instance${init.path ?? '/organizations'}`, {
      method: init.method ?? 'POST',
      headers: {
        'content-type': 'application/json',
        ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }),
        ...init.headers,
      },
      ...(init.method === 'GET' ? {} : { body: JSON.stringify(init.body ?? BODY) }),
    }, (init.env ?? { LUMIBASE_INSTANCE_TOKEN: TOKEN }) as unknown as AppEnv['Bindings']);
  return { call, touched, consume };
}

afterEach(() => vi.restoreAllMocks());

describe('instance plane — trust boundary', () => {
  it('answers 404 for every method when no credential is configured, without rate-limit or database work', async () => {
    for (const env of [{}, { LUMIBASE_INSTANCE_TOKEN: '' }, { LUMIBASE_INSTANCE_TOKEN: 'too-short' }] as Array<{ LUMIBASE_INSTANCE_TOKEN?: string }>) {
      const h = harness();
      for (const method of ['POST', 'GET', 'PATCH', 'PUT', 'DELETE']) {
        const res = await h.call({ method, env, token: env.LUMIBASE_INSTANCE_TOKEN || TOKEN, headers: { 'idempotency-key': 'key-12345678' } });
        expect(res.status, `${method} ${JSON.stringify(env)}`).toBe(404);
        expect(await res.json()).toEqual({ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] });
      }
      expect(h.consume).not.toHaveBeenCalled();
      expect(h.touched.count).toBe(0);
    }
  });

  it('answers the same 404 for a wrong or missing credential and never opens the database', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const h = harness();
    for (const token of [null, 'wrong-token-wrong-token-wrong-token-1234', `${TOKEN}x`]) {
      const res = await h.call({ token, headers: { 'idempotency-key': 'key-12345678' } });
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ errors: [{ code: 'NOT_FOUND', message: 'Route not found.' }] });
    }
    expect(h.touched.count).toBe(0);
    // Not even a header tells a configured plane from an absent one.
    const unset = await harness().call({ env: {}, headers: { 'idempotency-key': 'key-12345678' } });
    const wrong = await h.call({ token: 'wrong-token-wrong-token-wrong-token-1234', headers: { 'idempotency-key': 'key-12345678' } });
    expect([...wrong.headers]).toEqual([...unset.headers]);
    // The denial line names the event, never the presented or configured secret.
    const lines = warn.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('instance_access_denied');
    expect(lines).not.toContain(TOKEN);
    expect(lines).not.toContain('wrong-token');
  });

  it('rate-limits per IP before the credential is checked and before any database work', async () => {
    const h = harness();
    const env = { LUMIBASE_INSTANCE_TOKEN: TOKEN, LUMIBASE_INSTANCE_RATE_LIMIT: '2' };
    expect((await h.call({ env, token: 'wrong-token-wrong-token-wrong-token-1234' })).status).toBe(404);
    expect((await h.call({ env, token: 'wrong-token-wrong-token-wrong-token-1234' })).status).toBe(404);
    // Budget spent by failed attempts: even the right credential is throttled.
    const blocked = await h.call({ env });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get('retry-after')).toBeTruthy();
    expect(h.consume).toHaveBeenCalledWith('rl:instance:203.0.113.7', 2, 60);
    expect(h.touched.count).toBe(0);
  });

  it('without a client IP, anonymous traffic cannot spend the credential holder\'s budget', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const env = { LUMIBASE_INSTANCE_TOKEN: TOKEN, LUMIBASE_INSTANCE_RATE_LIMIT: '2' };
    const wrong = 'wrong-token-wrong-token-wrong-token-1234';
    // `extractClientIp` answers the literal 'unknown'; a missing value is treated the same.
    for (const ip of ['unknown', null]) {
      const h = harness({ ip });
      expect((await h.call({ env, token: wrong })).status).toBe(404);
      expect((await h.call({ env, token: wrong })).status).toBe(404);
      // Guessing stays capped …
      expect((await h.call({ env, token: wrong })).status).toBe(429);
      // … while the operator still gets through (an authorized GET is the plane's 404, not 429).
      const own = await h.call({ env, method: 'GET' });
      expect(own.status, String(ip)).toBe(404);
      expect(h.consume).toHaveBeenCalledWith('rl:instance:noip:anonymous', 2, 60);
      expect(h.consume).toHaveBeenLastCalledWith(expect.stringMatching(/^rl:instance:noip:credential:[0-9a-f]{8}$/), 2, 60);
      expect(JSON.stringify(h.consume!.mock.calls)).not.toContain(TOKEN);
      expect(h.touched.count).toBe(0);
    }
  });

  it('has no off switch for the limiter and fails closed when it cannot answer', async () => {
    const h = harness();
    await h.call({ env: { LUMIBASE_INSTANCE_TOKEN: TOKEN, LUMIBASE_INSTANCE_RATE_LIMIT: '0' }, token: 'wrong-token-wrong-token-wrong-token-1234' });
    expect(h.consume).toHaveBeenCalledWith('rl:instance:203.0.113.7', DEFAULT_INSTANCE_RATE_LIMIT, 60);

    const none = harness({ limiter: undefined });
    expect((await none.call()).status).toBe(503);
    const broken = harness({ limiter: { consume: async () => { throw new Error('redis down'); } } });
    const res = await broken.call();
    expect(res.status).toBe(503);
    expect((await res.json() as { errors: { code: string }[] }).errors[0]!.code).toBe('RATE_LIMIT_UNAVAILABLE');
    expect(none.touched.count + broken.touched.count).toBe(0);
  });

  it('is creation-only: an authorized caller gets 404 for every other method and path', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const h = harness();
    for (const [method, path] of [
      ['GET', '/organizations'], ['PATCH', '/organizations'], ['PUT', '/organizations'], ['DELETE', '/organizations'],
      ['GET', '/organizations/org_1'], ['PATCH', '/organizations/org_1'], ['DELETE', '/organizations/org_1'],
      ['POST', '/organizations/org_1'], ['POST', '/sites'], ['DELETE', '/sites/site_1'], ['GET', '/'],
    ] as const) {
      const res = await h.call({ method, path, headers: { 'idempotency-key': 'key-12345678' } });
      expect(res.status, `${method} ${path}`).toBe(404);
    }
    expect(h.touched.count).toBe(0);
  });

  it('never logs the credential on an authorized call', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const h = harness();
    await h.call({ method: 'GET' });
    const lines = log.mock.calls.map((c) => String(c[0])).join('\n');
    expect(lines).toContain('instance_access');
    expect(lines).not.toContain(TOKEN);
  });
});
