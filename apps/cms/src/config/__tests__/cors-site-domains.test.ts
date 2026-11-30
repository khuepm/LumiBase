import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import type { CacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../../env';
import { resolveCorsOrigin } from '../cors';
import { resolveSiteDomainCorsOrigin } from '../cors-site-domains';
import { hostSiteLookup, type HostSiteLookup } from '../../services/domains/host-lookup';
import { getHostMapping } from '../../services/domains/host-cache';

function makeCache(seed: Record<string, string>): CacheProvider & { reads: string[] } {
  const store = new Map<string, string>(Object.entries(seed));
  const reads: string[] = [];
  return {
    reads,
    get: async <T = string>(key: string) => {
      reads.push(key);
      return (store.get(key) ?? null) as T | null;
    },
    getEntry: async <T>(key: string) => {
      reads.push(key);
      const value = store.get(key);
      return value === undefined ? { state: 'miss' as const } : { state: 'hit' as const, value: value as T };
    },
    set: async (key, value) => void store.set(key, value),
    setNegative: async () => undefined,
    delete: async (key) => void store.delete(key),
    invalidateByTag: async () => undefined,
    increment: async () => 1,
  };
}

/** The cache-only lookup (no database behind it). */
const lookupOf = (cache: CacheProvider): HostSiteLookup => (host) => getHostMapping(cache, host);

const DOMAINS = {
  'site-host:api.acme.test': 'site_acme',
  'site-host:acme.test': 'site_acme',
  'site-host:blog.other.test': 'site_other',
};

describe('resolveSiteDomainCorsOrigin', () => {
  it('allows a verified domain of the site the request host resolves to', async () => {
    const cache = makeCache(DOMAINS);
    await expect(
      resolveSiteDomainCorsOrigin('https://acme.test', { host: 'api.acme.test', siteHeader: undefined }, lookupOf(cache)),
    ).resolves.toBe('https://acme.test');
  });

  it('strips the port from Host like withTenant does', async () => {
    const cache = makeCache(DOMAINS);
    await expect(
      resolveSiteDomainCorsOrigin('https://acme.test', { host: 'API.acme.test:8787', siteHeader: undefined }, lookupOf(cache)),
    ).resolves.toBe('https://acme.test');
  });

  it("refuses another site's verified domain", async () => {
    const cache = makeCache(DOMAINS);
    await expect(
      resolveSiteDomainCorsOrigin('https://blog.other.test', { host: 'api.acme.test', siteHeader: undefined }, lookupOf(cache)),
    ).resolves.toBeUndefined();
  });

  it('refuses an origin that is not a verified domain at all', async () => {
    const cache = makeCache(DOMAINS);
    await expect(
      resolveSiteDomainCorsOrigin('https://evil.test', { host: 'api.acme.test', siteHeader: undefined }, lookupOf(cache)),
    ).resolves.toBeUndefined();
  });

  it('refuses when the request host maps to no site (shared API host)', async () => {
    const cache = makeCache(DOMAINS);
    await expect(
      resolveSiteDomainCorsOrigin('https://acme.test', { host: 'api.shared.test', siteHeader: undefined }, lookupOf(cache)),
    ).resolves.toBeUndefined();
    // Stops after the host lookup: no read for the origin.
    expect(cache.reads).toEqual(['site-host:api.shared.test']);
  });

  it('refuses when X-Lumi-Site names a different site than the host', async () => {
    const cache = makeCache(DOMAINS);
    await expect(
      resolveSiteDomainCorsOrigin('https://acme.test', { host: 'api.acme.test', siteHeader: 'site_other' }, lookupOf(cache)),
    ).resolves.toBeUndefined();
    await expect(
      resolveSiteDomainCorsOrigin('https://acme.test', { host: 'api.acme.test', siteHeader: 'site_acme' }, lookupOf(cache)),
    ).resolves.toBe('https://acme.test');
  });

  it.each([
    ['plain http', 'http://acme.test'],
    ['non-default port', 'https://acme.test:8443'],
    ['non-canonical spelling', 'https://ACME.test'],
    ['trailing slash', 'https://acme.test/'],
    ['wildcard', '*'],
    ['null origin', 'null'],
  ])('refuses %s', async (_label, origin) => {
    const cache = makeCache(DOMAINS);
    await expect(
      resolveSiteDomainCorsOrigin(origin, { host: 'api.acme.test', siteHeader: undefined }, lookupOf(cache)),
    ).resolves.toBeUndefined();
  });

  it('does nothing without an origin or a lookup', async () => {
    await expect(
      resolveSiteDomainCorsOrigin(undefined, { host: 'api.acme.test', siteHeader: undefined }, lookupOf(makeCache(DOMAINS))),
    ).resolves.toBeUndefined();
    await expect(
      resolveSiteDomainCorsOrigin('https://acme.test', { host: 'api.acme.test', siteHeader: undefined }, undefined),
    ).resolves.toBeUndefined();
  });
});

/** The same composition `index.ts` uses: env allowlist first, then site domains. */
function buildApp(
  cache: CacheProvider,
  env: { CORS_ALLOWED_ORIGINS?: string } = {},
  database?: unknown,
) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('runtime', { cache, database } as never);
    await next();
  });
  app.use(
    '*',
    cors({
      origin: async (origin, c) =>
        resolveCorsOrigin(origin, { LUMIBASE_ENV: 'production', ...env }) ??
        (await resolveSiteDomainCorsOrigin(
          origin,
          { host: c.req.header('host'), siteHeader: c.req.header('x-lumi-site') },
          hostSiteLookup(c.get('runtime') as AppEnv['Variables']['runtime'] | undefined, null),
        )),
      credentials: true,
      allowHeaders: ['Authorization', 'Content-Type', 'X-Lumi-Site'],
    }),
  );
  app.get('/api/v1/items/articles', (c) => c.json({ data: [] }));
  return app;
}

describe('CORS with site domains (composed like index.ts)', () => {
  it('answers a preflight from a sibling verified domain with that exact origin', async () => {
    const app = buildApp(makeCache(DOMAINS));
    const res = await app.request('/api/v1/items/articles', {
      method: 'OPTIONS',
      headers: {
        host: 'api.acme.test',
        origin: 'https://acme.test',
        'access-control-request-method': 'GET',
        'access-control-request-headers': 'authorization',
      },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://acme.test');
    expect(res.headers.get('access-control-allow-credentials')).toBe('true');
  });

  it("grants nothing to another site's domain", async () => {
    const app = buildApp(makeCache(DOMAINS));
    const res = await app.request('/api/v1/items/articles', {
      headers: { host: 'api.acme.test', origin: 'https://blog.other.test' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('keeps the deployment allowlist working unchanged', async () => {
    const app = buildApp(makeCache({}), { CORS_ALLOWED_ORIGINS: 'https://studio.example.com' });
    const res = await app.request('/api/v1/items/articles', {
      headers: { host: 'api.shared.test', origin: 'https://studio.example.com' },
    });
    expect(res.headers.get('access-control-allow-origin')).toBe('https://studio.example.com');
  });

  it('grants a sibling active domain with a cold host cache (read-through to the domain table)', async () => {
    const rows = [
      { siteId: 'site_acme', hostname: 'api.acme.test', status: 'active' },
      { siteId: 'site_acme', hostname: 'acme.test', status: 'active' },
      { siteId: 'site_acme', hostname: 'pending.acme.test', status: 'verifying' },
    ];
    const sql = Object.assign(() => undefined, {
      unsafe: (text: string, params: unknown[] = []) => {
        const [hostname, status] = params as string[];
        const out = text.includes('lumibase_site_domains')
          ? rows.filter((r) => r.hostname === hostname && r.status === status).map((r) => [r.siteId])
          : [];
        const p = Promise.resolve(out);
        return Object.assign(p, { values: () => p });
      },
      options: { parsers: {}, serializers: {} },
    });
    const database = { getConnection: () => sql, getSystemConnection: () => sql, hasSystemConnection: () => true };
    const app = buildApp(makeCache({}), {}, database);
    const granted = await app.request('/api/v1/items/articles', {
      headers: { host: 'api.acme.test', origin: 'https://acme.test' },
    });
    expect(granted.headers.get('access-control-allow-origin')).toBe('https://acme.test');

    const pending = await app.request('/api/v1/items/articles', {
      headers: { host: 'api.acme.test', origin: 'https://pending.acme.test' },
    });
    expect(pending.headers.get('access-control-allow-origin')).toBeNull();
  });
});
