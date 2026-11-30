import { describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AppEnv } from '../env';
import { deliverRouter } from '../routes/deliver';
import { edgeUrlIndexKey, purgeEdgeByTag, type CacheProvider, type EdgeCacheProvider } from '@lumibase/runtime';
import { audiences, experiments } from '@lumibase/database';

/**
 * Route-level tests for Delivery API HTTP caching
 * (high-load-cache-readiness Req 1.1–1.7; design §3, §13.4 Properties P1–P3).
 *
 * Uses a fluent fake DB (mirrors cdc-routes.test.ts / config-export.test.ts
 * conventions) so the handler runs without a real Postgres. The fake replays
 * a queue of result sets — one entry per `db.select()` call, in execution
 * order — and counts how many selects the handler issued, which is exactly
 * what Property P2 (304 answered WITHOUT hydrating sections) asserts.
 */

type Row = Record<string, unknown>;

function fakeDb(queue: Row[][]) {
  let selects = 0;
  const db = {
    select: () => {
      let result: Promise<Row[]> | null = null;
      const builder = {
        // Personalisation (#762): a site with no audiences. Answered outside
        // the queue so the counts below stay about content queries.
        from: (table: unknown) => {
          // A/B experiments (#763): no running experiment, same treatment.
          if (table === audiences || table === experiments) {
            result = Promise.resolve([]);
          } else {
            result = Promise.resolve(queue[selects] ?? []);
            selects += 1;
          }
          return builder;
        },
        where: () => builder,
        limit: () => builder,
        orderBy: () => builder,
        innerJoin: () => builder,
        then: (
          onFulfilled?: (value: Row[]) => unknown,
          onRejected?: (reason: unknown) => unknown,
        ) => result!.then(onFulfilled, onRejected),
      };
      return builder;
    },
    selectCount: () => selects,
  };
  return db;
}

function appWith(db: ReturnType<typeof fakeDb>, edgeCache?: EdgeCacheProvider) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.set('db', db as never);
    if (edgeCache) {
      c.set('runtime', { edgeCache } as AppEnv['Variables']['runtime']);
    }
    await next();
  });
  app.route('/api/v1/deliver', deliverRouter);
  return app;
}

const PAGE_ROW: Row = {
  id: 'pg_1',
  siteId: 'site-a',
  slug: 'home',
  title: 'Home',
  layoutConfig: {
    sections: [
      { id: 's1', component: 'hero', source: { collection: 'posts', limit: 2 } },
    ],
  },
  createdAt: new Date('2026-01-01T00:00:00Z'),
  updatedAt: new Date('2026-06-01T00:00:00Z'),
};

const FINGERPRINT_ROW: Row = { maxUpdatedAt: '2026-06-30 10:00:00', visibleCount: 7 };

const COLLECTION_ROW: Row = { id: 'col_1', siteId: 'site-a', name: 'posts' };

const ITEM_ROW: Row = {
  id: 'it_1',
  status: 'published',
  sort: 0,
  data: { title: 'Hello' },
  createdAt: new Date('2026-05-01T00:00:00Z'),
  updatedAt: new Date('2026-05-02T00:00:00Z'),
};

const URL = '/api/v1/deliver/page/site-a/home';

describe('GET /deliver/page — HTTP caching', () => {
  it('serves 200 with ETag, public Cache-Control and Vary (Req 1.1, 1.2, 1.5)', async () => {
    const db = fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]);
    const res = await appWith(db).request(URL);

    expect(res.status).toBe(200);
    expect(res.headers.get('etag')).toMatch(/^W\/"[0-9a-f]{32}"$/);
    expect(res.headers.get('cache-control')).toBe(
      'public, s-maxage=60, stale-while-revalidate=300',
    );
    // Every input `middleware/tenant.ts` resolves the site from, except
    // `?site=` which is already part of the cache key (#390).
    expect(res.headers.get('vary')).toBe('X-Lumi-Site, Host');

    const body = (await res.json()) as { sections: Array<{ data: { items: unknown[] } }> };
    expect(body.sections[0]?.data.items).toHaveLength(1);
    expect(db.selectCount()).toBe(5); // page + fingerprint + collection + items + withheld fields
  });

  it('answers a matching If-None-Match with 304 WITHOUT hydrating sections (Req 1.3; Property P2)', async () => {
    const first = fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]);
    const initial = await appWith(first).request(URL);
    const etag = initial.headers.get('etag')!;

    const second = fakeDb([[PAGE_ROW], [FINGERPRINT_ROW]]);
    const res = await appWith(second).request(URL, {
      headers: { 'If-None-Match': etag },
    });

    expect(res.status).toBe(304);
    expect(await res.text()).toBe('');
    expect(res.headers.get('etag')).toBe(etag);
    // Only page lookup + fingerprint aggregate ran — no section queries.
    expect(second.selectCount()).toBe(2);
  });

  it('rotates the ETag when site content changes (Req 1.7c; Property P1)', async () => {
    const before = await appWith(
      fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]),
    ).request(URL);
    const after = await appWith(
      fakeDb([
        [PAGE_ROW],
        [{ maxUpdatedAt: '2026-07-01 09:00:00', visibleCount: 8 }],
        [COLLECTION_ROW],
        [ITEM_ROW],
      ]),
    ).request(URL);

    expect(before.headers.get('etag')).not.toBe(after.headers.get('etag'));
  });

  it('marks credentialed requests private/no-store with no shared ETag (Req 1.4; Property P3)', async () => {
    const db = fakeDb([[PAGE_ROW], [COLLECTION_ROW], [ITEM_ROW]]);
    const res = await appWith(db).request(URL, {
      headers: { Authorization: 'Bearer token-123' },
    });

    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('private, no-store');
    expect(res.headers.get('etag')).toBeNull();
    // Credentialed path skips the fingerprint aggregate entirely
    // (page + collection + items + withheld fields).
    expect(db.selectCount()).toBe(4);
  });

  it('marks 404 responses no-store', async () => {
    const db = fakeDb([[]]);
    const res = await appWith(db).request('/api/v1/deliver/page/site-a/missing');

    expect(res.status).toBe(404);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  /**
   * #390 — `Vary` must name every header the tenant is resolved from, so a
   * shared cache keys on them instead of relying on each CDN to include
   * `Host` by convention.
   */
  it('declares Host alongside X-Lumi-Site on every publicly cacheable response', async () => {
    const page = fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]);
    const pageRes = await appWith(page).request(URL);

    // llms.txt is browser-cacheable (`max-age`, not just `s-maxage`) and
    // previously carried no Vary at all.
    const site = fakeDb([
      [{ id: 'site-a', name: 'Site A', domain: null }],
      [],
      [],
    ]);
    const llmsRes = await appWith(site).request('/api/v1/deliver/llms.txt/site-a');

    expect(pageRes.headers.get('vary')).toBe('X-Lumi-Site, Host');
    expect(llmsRes.status).toBe(200);
    expect(llmsRes.headers.get('cache-control')).toBe('public, max-age=300');
    expect(llmsRes.headers.get('vary')).toBe('X-Lumi-Site, Host');
  });

  it('calls edgeCache.put on a cacheable 200 response (Req 1.6)', async () => {
    const db = fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]);
    const put = vi.fn(async (_req: Request, _response: Response) => undefined);
    const match = vi.fn(async (_req: Request) => null);
    const purge = vi.fn(async (_target: { urls: string[]; tags?: string[] }) => 0);
    const edgeCache: EdgeCacheProvider = { match, put, purge };

    const res = await appWith(db, edgeCache).request(URL);

    expect(res.status).toBe(200);
    expect(match).toHaveBeenCalledOnce();
    expect(put).toHaveBeenCalledOnce();
    const stored = put.mock.calls[0]?.[1];
    expect(stored).toBeInstanceOf(Response);
    expect((stored as Response).status).toBe(200);
  });

  /** #684 — the composer preview must show a save at once and never seed the shared copy. */
  it('neither reads nor writes the edge for ?preview=true and answers no-store', async () => {
    const db = fakeDb([[PAGE_ROW], [COLLECTION_ROW], [ITEM_ROW]]);
    const put = vi.fn(async (_req: Request, _response: Response) => undefined);
    const match = vi.fn(async (_req: Request) => new Response('stale', { status: 200 }));
    const purge = vi.fn(async (_target: { urls: string[]; tags?: string[] }) => 0);
    const edgeCache: EdgeCacheProvider = { match, put, purge };

    const res = await appWith(db, edgeCache).request(`${URL}?preview=true`);

    expect(res.status).toBe(200);
    expect(await res.text()).not.toBe('stale');
    expect(match).not.toHaveBeenCalled();
    expect(put).not.toHaveBeenCalled();
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('etag')).toBeNull();
  });

  /** URL-keyed store — request headers are not part of the key, as with the Cache API. */
  function urlKeyedEdge() {
    const store = new Map<string, Response>();
    const edgeCache: EdgeCacheProvider = {
      async match(req) {
        const hit = store.get(req.url);
        return hit ? hit.clone() : null;
      },
      async put(req, res) {
        store.set(req.url, res.clone());
      },
      async purge() {
        return 0;
      },
    };
    return { edgeCache, store };
  }

  /** #622 B1 — a 304 must never become the edge copy of the page. */
  it('never stores a 304, so a client without a cached copy still gets the page', async () => {
    const etag = (
      await appWith(fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]])).request(URL)
    ).headers.get('etag')!;
    const { edgeCache, store } = urlKeyedEdge();

    const revalidated = await appWith(fakeDb([[PAGE_ROW], [FINGERPRINT_ROW]]), edgeCache).request(URL, {
      headers: { 'If-None-Match': etag },
    });
    expect(revalidated.status).toBe(304);
    expect(store.size).toBe(0);

    const fresh = await appWith(
      fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]),
      edgeCache,
    ).request(URL);
    expect(fresh.status).toBe(200);
    expect(((await fresh.json()) as { sections: unknown[] }).sections).toHaveLength(1);
  });

  it('answers If-None-Match from an edge hit with 304, and a plain request with the full page', async () => {
    const { edgeCache } = urlKeyedEdge();
    const first = await appWith(
      fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]),
      edgeCache,
    ).request(URL);
    const etag = first.headers.get('etag')!;

    // No DB rows queued: both answers must come from the edge copy.
    const conditional = await appWith(fakeDb([]), edgeCache).request(URL, {
      headers: { 'If-None-Match': etag },
    });
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe('');
    expect(conditional.headers.get('etag')).toBe(etag);

    const plain = await appWith(fakeDb([]), edgeCache).request(URL);
    expect(plain.status).toBe(200);
  });

  /** #622 B2 — query noise must not mint edge entries or index URLs. */
  it('keys the edge on the canonical URL, ignoring unrelated query parameters', async () => {
    const { edgeCache, store } = urlKeyedEdge();
    for (const noise of ['?r=1', '?r=2&utm_source=x', '?r=3']) {
      await appWith(
        fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]),
        edgeCache,
      ).request(URL + noise);
    }
    expect([...store.keys()]).toEqual([`http://localhost${URL}`]);
  });

  /** Map-backed CacheProvider: JSON in, parsed JSON out, like the real adapters. */
  function memoryAppCache() {
    const store = new Map<string, string>();
    const parse = (raw: string): unknown => {
      try {
        return JSON.parse(raw);
      } catch {
        return raw;
      }
    };
    const cache = {
      async get(key: string) {
        const raw = store.get(key);
        return raw === undefined ? null : parse(raw);
      },
      async set(key: string, value: string) {
        store.set(key, value);
      },
      async delete(key: string) {
        store.delete(key);
      },
      async invalidateByTag() {},
      async getEntry(key: string) {
        const raw = store.get(key);
        return raw === undefined ? { state: 'miss' as const } : { state: 'hit' as const, value: parse(raw) };
      },
      async setNegative() {},
    } as unknown as CacheProvider;
    return { cache, store };
  }

  function appWithRuntime(db: ReturnType<typeof fakeDb>, runtime: { cache?: CacheProvider; edgeCache?: EdgeCacheProvider }) {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db as never);
      c.set('runtime', runtime as AppEnv['Variables']['runtime']);
      await next();
    });
    app.route('/api/v1/deliver', deliverRouter);
    return app;
  }

  /** #622 B1, application-cache-hit branch (review on #623). */
  it('answers a conditional app-cache hit with 304 without DB or edge writes, then serves 200 to a plain request', async () => {
    const { cache } = memoryAppCache();
    // Warm the app cache through the fresh path, with no edge in the way.
    const warm = await appWithRuntime(
      fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]),
      { cache },
    ).request(URL);
    const etag = warm.headers.get('etag')!;

    const put = vi.fn(async (_req: Request, _res: Response) => undefined);
    const edgeCache: EdgeCacheProvider = { match: async () => null, put, purge: async () => 0 };

    const conditionalDb = fakeDb([]);
    const conditional = await appWithRuntime(conditionalDb, { cache, edgeCache }).request(URL, {
      headers: { 'If-None-Match': etag },
    });
    expect(conditional.status).toBe(304);
    expect(await conditional.text()).toBe('');
    expect(conditionalDb.selectCount()).toBe(0);
    expect(put).not.toHaveBeenCalled();

    const plainDb = fakeDb([]);
    const plain = await appWithRuntime(plainDb, { cache, edgeCache }).request(URL);
    expect(plain.status).toBe(200);
    expect(((await plain.json()) as { sections: unknown[] }).sections).toHaveLength(1);
    expect(plainDb.selectCount()).toBe(0);
    expect(put).toHaveBeenCalledOnce();
    expect((put.mock.calls[0]?.[1] as Response).status).toBe(200);
  });

  /** #622 B2, purge index side (review on #623). */
  it('records only the canonical URL in the purge index and hands it to the URL fallback', async () => {
    const { cache } = memoryAppCache();
    for (const noise of ['?r=1', '?r=2&utm_source=x', '?r=3']) {
      // Fresh edge each time so every request reaches the indexing code.
      await appWithRuntime(
        fakeDb([[PAGE_ROW], [FINGERPRINT_ROW], [COLLECTION_ROW], [ITEM_ROW]]),
        { cache, edgeCache: urlKeyedEdge().edgeCache },
      ).request(URL + noise);
    }
    const canonical = `http://localhost${URL}`;
    expect(await cache.get(edgeUrlIndexKey('deliver:site-a'))).toEqual([canonical]);

    const purge = vi.fn(async (_target: { urls: string[]; tags?: string[] }) => 1);
    await purgeEdgeByTag(cache, { match: async () => null, put: async () => undefined, purge }, 'deliver:site-a');
    expect(purge).toHaveBeenCalledWith({ urls: [canonical], tags: ['deliver:site-a'] });
  });
});
