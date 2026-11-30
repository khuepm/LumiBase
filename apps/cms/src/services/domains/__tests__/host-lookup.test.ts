import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { DatabaseResolver } from '@lumibase/contracts/platform';
import type { CacheProvider, RuntimeContext } from '@lumibase/runtime';
import type { AppEnv } from '../../../env';
import { withTenant } from '../../../middleware/tenant';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../../../platform/registry';
import { putHostMapping } from '../host-cache';
import { MISS_TTL_SECONDS, resolveHostSite } from '../host-lookup';

/**
 * Host → site read-through (`host-lookup.ts`): an active domain still
 * resolves after its `site-host:<fqdn>` cache entry expired (cold cache).
 *
 * The database is a fake postgres.js client that answers the
 * `lumibase_site_domains` lookup from an in-memory table and records each
 * query; nothing connects.
 */

type Row = { siteId: string; hostname: string; status: string };

/** A cache with tombstones, like the runtime adapters (`getEntry` / `setNegative`). */
function makeCache() {
  const store = new Map<string, { value: string; negative: boolean; ttl?: number }>();
  const cache: CacheProvider = {
    get: async <T = string>(key: string) => {
      const e = store.get(key);
      return (e && !e.negative ? e.value : null) as T | null;
    },
    getEntry: async <T>(key: string) => {
      const e = store.get(key);
      if (!e) return { state: 'miss' as const };
      if (e.negative) return { state: 'negative' as const };
      return { state: 'hit' as const, value: e.value as T };
    },
    set: async (key, value, options) => void store.set(key, { value, negative: false, ttl: options?.ttl }),
    setNegative: async (key, options) => void store.set(key, { value: '', negative: true, ttl: options?.ttl }),
    delete: async (key) => void store.delete(key),
    invalidateByTag: async () => undefined,
    increment: async () => 1,
  };
  return { cache, store };
}

/**
 * Fake postgres.js client for drizzle: answers a select on
 * `lumibase_site_domains` by the hostname/status parameters.
 */
function fakeDomainsDb(rows: Row[]) {
  const queries: string[] = [];
  const run = (text: string, params: unknown[] = []) => {
    queries.push(text);
    if (!text.includes('lumibase_site_domains')) return [];
    const [hostname, status] = params as string[];
    return rows.filter((r) => r.hostname === hostname && r.status === status).map((r) => [r.siteId]);
  };
  const sql = Object.assign(() => undefined, {
    unsafe: (text: string, params?: unknown[]) => {
      const p = Promise.resolve().then(() => run(text, params));
      return Object.assign(p, { values: () => p });
    },
    options: { parsers: {}, serializers: {} },
  });
  return { sql, queries };
}

function runtimeWith(cache: CacheProvider, rows: Row[]) {
  const db = fakeDomainsDb(rows);
  const runtime = {
    cache,
    database: { getConnection: () => db.sql, getSystemConnection: () => db.sql, hasSystemConnection: () => true },
  } as unknown as RuntimeContext;
  return { runtime, queries: db.queries };
}

const ACTIVE: Row = { siteId: 'site_acme', hostname: 'api.acme.test', status: 'active' };
const PENDING: Row = { siteId: 'site_acme', hostname: 'pending.acme.test', status: 'pending_dns' };

afterEach(() => {
  resetPlatformSeamsForTests();
  vi.restoreAllMocks();
});

describe('resolveHostSite (no database resolver)', () => {
  it('cold cache + active domain: reads the domain table once and re-populates the cache', async () => {
    const { cache, store } = makeCache();
    const { runtime, queries } = runtimeWith(cache, [ACTIVE]);
    expect(await resolveHostSite(runtime, 'API.acme.test')).toBe('site_acme');
    expect(queries).toHaveLength(1);
    expect(store.get('site-host:api.acme.test')).toMatchObject({ value: 'site_acme', negative: false });
    expect(await resolveHostSite(runtime, 'api.acme.test')).toBe('site_acme');
    expect(queries).toHaveLength(1);
  });

  it('a pending or removed domain does not resolve, and the miss is remembered briefly', async () => {
    const { cache, store } = makeCache();
    const { runtime, queries } = runtimeWith(cache, [ACTIVE, PENDING]);
    expect(await resolveHostSite(runtime, 'pending.acme.test')).toBeNull();
    expect(await resolveHostSite(runtime, 'gone.acme.test')).toBeNull();
    expect(store.get('site-host:pending.acme.test')).toMatchObject({ negative: true, ttl: MISS_TTL_SECONDS });
    expect(queries).toHaveLength(2);
    expect(await resolveHostSite(runtime, 'gone.acme.test')).toBeNull();
    expect(queries).toHaveLength(2);
  });

  it('activation overwrites the remembered miss', async () => {
    const { cache } = makeCache();
    const { runtime } = runtimeWith(cache, []);
    expect(await resolveHostSite(runtime, 'new.acme.test')).toBeNull();
    await putHostMapping(cache, 'new.acme.test', 'site_acme');
    expect(await resolveHostSite(runtime, 'new.acme.test')).toBe('site_acme');
  });

  it('a failing lookup answers no site and caches nothing', async () => {
    const { cache, store } = makeCache();
    const runtime = {
      cache,
      database: {
        getSystemConnection: () => {
          throw new Error('db down');
        },
      },
    } as unknown as RuntimeContext;
    vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await resolveHostSite(runtime, 'api.acme.test')).toBeNull();
    expect(store.size).toBe(0);
  });
});

describe('resolveHostSite (database resolver registered)', () => {
  function register(extra: Partial<DatabaseResolver<RuntimeContext>>) {
    registerPlatformSeams({
      database: { resolve: () => Promise.reject(new Error('unused')), targets: async () => [], ...extra },
    });
  }

  it('without resolveHost: never queries the runtime database, a miss stays a miss (nothing cached)', async () => {
    register({});
    const { cache, store } = makeCache();
    const { runtime, queries } = runtimeWith(cache, [ACTIVE]);
    expect(await resolveHostSite(runtime, 'api.acme.test')).toBeNull();
    expect(queries).toEqual([]);
    expect(store.size).toBe(0);
  });

  it('with resolveHost: asks it on a miss and caches the answer (and a null as a miss)', async () => {
    const resolveHost = vi.fn(async (_ctx: unknown, host: string) => (host === 'api.acme.test' ? { siteId: 'site_acme' } : null));
    register({ resolveHost });
    const { cache, store } = makeCache();
    const { runtime, queries } = runtimeWith(cache, []);
    expect(await resolveHostSite(runtime, 'api.acme.test')).toBe('site_acme');
    expect(await resolveHostSite(runtime, 'api.acme.test')).toBe('site_acme');
    expect(await resolveHostSite(runtime, 'nope.test')).toBeNull();
    expect(resolveHost).toHaveBeenCalledTimes(2);
    expect(store.get('site-host:nope.test')).toMatchObject({ negative: true });
    expect(queries).toEqual([]);
  });

  it('a malformed or failing resolveHost answers no site and caches nothing', async () => {
    register({ resolveHost: async () => ({ siteId: 42 }) as unknown as { siteId: string } });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { cache, store } = makeCache();
    const { runtime } = runtimeWith(cache, []);
    expect(await resolveHostSite(runtime, 'api.acme.test')).toBeNull();
    expect(store.size).toBe(0);
  });

  it('registration refuses a resolveHost that is not a function', () => {
    expect(() => register({ resolveHost: 'x' as never })).toThrow(/resolveHost/);
  });
});

describe('withTenant with a cold host cache', () => {
  function app(runtime: RuntimeContext) {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('runtime', runtime);
      await next();
    });
    a.use('*', withTenant());
    a.get('/api/v1/items/articles', (c) => c.json({ siteId: c.get('siteId') }));
    return a;
  }

  it('an active domain resolves the site (no X-Lumi-Site)', async () => {
    const { cache } = makeCache();
    const { runtime } = runtimeWith(cache, [ACTIVE]);
    const res = await app(runtime).request('/api/v1/items/articles', { headers: { host: 'api.acme.test' } }, {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ siteId: 'site_acme' });
  });

  it('a pending domain still needs X-Lumi-Site', async () => {
    const { cache } = makeCache();
    const { runtime } = runtimeWith(cache, [PENDING]);
    const res = await app(runtime).request('/api/v1/items/articles', { headers: { host: 'pending.acme.test' } }, {});
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ errors: [{ code: 'TENANT_REQUIRED' }] });
  });
});
