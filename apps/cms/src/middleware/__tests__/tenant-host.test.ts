import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { CacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';

const lookup = vi.hoisted(() => ({ fn: vi.fn(async (_db: unknown, _host: string): Promise<string | null> => null) }));
vi.mock('../../services/domains/host-lookup', () => ({
  lookupActiveDomainSite: (db: unknown, host: string) => lookup.fn(db, host),
}));
vi.mock('../db', () => ({ systemDbFor: () => ({}) }));

const { withTenant } = await import('../tenant');

/** Minimal in-memory CacheProvider for the tenant lookup. */
function makeCache(seed: Record<string, string> = {}): CacheProvider {
  const store = new Map<string, string>(Object.entries(seed));
  return {
    get: async <T = string>(key: string) => (store.get(key) ?? null) as T | null,
    getEntry: async <T>(key: string) => {
      const raw = store.get(key);
      if (raw === undefined) return { state: 'miss' as const };
      return { state: 'hit' as const, value: raw as T };
    },
    set: async (key, value) => void store.set(key, value),
    setNegative: async (key) => {
      store.set(key, JSON.stringify({ __lumi: 'neg', v: 1 }));
    },
    delete: async (key) => void store.delete(key),
    invalidateByTag: async () => undefined,
    increment: async (key, by = 1) => {
      const next = Number(store.get(key) ?? '0') + by;
      store.set(key, String(next));
      return next;
    },
  };
}

function buildApp(cache: CacheProvider, opts: { ip?: string; blocked?: boolean } = {}): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    // Stub the runtime so `c.get('runtime').cache` resolves.
    const rateLimiter = {
      consume: async () => ({ allowed: !opts.blocked, remaining: 0, resetAt: Math.ceil(Date.now() / 1000) + 60 }),
    };
    c.set('runtime', { cache, rateLimiter } as unknown as AppEnv['Variables']['runtime']);
    if (opts.ip) c.set('ip', opts.ip);
    await next();
  });
  app.use('*', withTenant());
  app.get('/api/v1/ping', (c) => c.json({ siteId: c.get('siteId') }));
  return app;
}

describe('withTenant — host resolution', () => {
  beforeEach(() => {
    lookup.fn.mockReset();
    lookup.fn.mockResolvedValue(null);
  });

  it('never routes a platform host, even with a cached mapping or a domain row', async () => {
    lookup.fn.mockResolvedValue('site-thief');
    const app = buildApp(makeCache({ 'site-host:api.lumibase.dev': 'site-thief' }));
    const res = await app.request('/api/v1/ping', { headers: { host: 'api.lumibase.dev' } }, { LUMIBASE_DEV_AUTH: 'false' });
    expect(res.status).toBe(400);
    expect(lookup.fn).not.toHaveBeenCalled();
  });

  it('refills a missing mapping from site_domains', async () => {
    lookup.fn.mockResolvedValue('site-wordai');
    const res = await buildApp(makeCache()).request('/api/v1/ping', { headers: { host: 'wordai.lumibase.dev' } });
    expect(await res.json()).toEqual({ siteId: 'site-wordai' });
  });

  it('skips the database lookup once the client IP spent its budget', async () => {
    lookup.fn.mockResolvedValue('site-wordai');
    const app = buildApp(makeCache(), { ip: '203.0.113.9', blocked: true });
    const res = await app.request('/api/v1/ping', { headers: { host: 'wordai.lumibase.dev' } }, { LUMIBASE_DEV_AUTH: 'false' });
    expect(res.status).toBe(400);
    expect(lookup.fn).not.toHaveBeenCalled();
  });

  it('does not look up a Host value that is not a hostname', async () => {
    await buildApp(makeCache()).request('/api/v1/ping', { headers: { host: 'x_y' } }, { LUMIBASE_DEV_AUTH: 'false' });
    expect(lookup.fn).not.toHaveBeenCalled();
  });

  it('resolves a custom domain via the site-host KV mapping', async () => {
    const app = buildApp(makeCache({ 'site-host:cms.acme.com': 'site-acme' }));
    const res = await app.request('/api/v1/ping', { headers: { host: 'cms.acme.com' } });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ siteId: 'site-acme' });
  });

  it('resolves a free subdomain via its full host (not just the first label)', async () => {
    const app = buildApp(makeCache({ 'site-host:acme.lumibase.dev': 'site-acme' }));
    const res = await app.request('/api/v1/ping', { headers: { host: 'acme.lumibase.dev' } });
    expect(await res.json()).toEqual({ siteId: 'site-acme' });
  });

  it('strips the port from the Host header before lookup', async () => {
    const app = buildApp(makeCache({ 'site-host:acme.com': 'site-acme' }));
    const res = await app.request('/api/v1/ping', { headers: { host: 'acme.com:8787' } });
    expect(await res.json()).toEqual({ siteId: 'site-acme' });
  });

  it('prefers the X-Lumi-Site header over any host mapping', async () => {
    const app = buildApp(makeCache({ 'site-host:acme.com': 'site-acme' }));
    const res = await app.request('/api/v1/ping', {
      headers: { host: 'acme.com', 'x-lumi-site': 'site-header' },
    });
    expect(await res.json()).toEqual({ siteId: 'site-header' });
  });

  it('falls back to the legacy subdomain mapping when no exact host match', async () => {
    const app = buildApp(makeCache({ 'site-domain:blog': 'site-blog' }));
    const res = await app.request('/api/v1/ping', { headers: { host: 'blog.api.lumibase.dev' } });
    expect(await res.json()).toEqual({ siteId: 'site-blog' });
  });

  it('returns TENANT_REQUIRED when nothing resolves', async () => {
    const app = buildApp(makeCache());
    const res = await app.request(
      '/api/v1/ping',
      { headers: { host: 'unknown.example.com' } },
      { LUMIBASE_DEV_AUTH: 'false' },
    );
    expect(res.status).toBe(400);
  });
});
