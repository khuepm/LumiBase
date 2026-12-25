import type { Database } from '@lumibase/database';
import { searchIndexName, type SearchProvider } from '@lumibase/runtime';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AppEnv } from '../../env';
import { searchRouter } from '../search';
import { ItemService } from '../../services/item-service';
import { PermissionService, type CompiledPermission } from '../../services/permission-service';
import { SchemaService } from '../../services/schema-service';

/** A permissive `read` grant on `articles` with no row-level rule. */
const allowAll = {
  collection: 'articles',
  action: 'read',
  rule: null,
  fields: ['*'],
  presets: {},
  validation: {},
  sources: [{ policyId: 'p', policyName: 'P' }],
} satisfies CompiledPermission;

/** Every hit's item exists and is readable. */
const allReadable = () =>
  vi.spyOn(ItemService.prototype, 'readableIds').mockImplementation(async (_collection, ids) => new Set(ids));

/** No collection has an encrypted field. */
beforeEach(() => {
  vi.spyOn(SchemaService.prototype, 'getCompiled').mockImplementation(async (name) => ({ name, fields: [] }) as never);
});

/** DB mock whose `where().limit()` resolves to the supplied collection rows. */
function makeDb(rows: unknown[]): Database {
  const fluent = {
    from: () => fluent,
    where: () => fluent,
    limit: () => Promise.resolve(rows),
  };
  return { select: () => fluent } as unknown as Database;
}

function makeSearch(hits?: Array<Record<string, unknown>>): SearchProvider & {
  search: ReturnType<typeof vi.fn>;
} {
  return {
    index: vi.fn(),
    delete: vi.fn(),
    getIndex: vi.fn(),
    configureIndex: vi.fn(),
    search: vi.fn().mockResolvedValue({
      hits: hits ?? [{ id: 'i1', _title: 'Hà Nội' }],
      totalHits: hits?.length ?? 1,
      processingTimeMs: 2,
    }),
  } as never;
}

function buildApp(opts: {
  siteId?: string;
  collectionRows?: unknown[];
  search?: SearchProvider | undefined;
}) {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.env = {} as never;
    c.set('siteId', opts.siteId ?? 'site_1');
    c.set('auth', { userId: 'user-1', email: 'u@example.test', roles: [], raw: {} } as never);
    c.set('db', makeDb(opts.collectionRows ?? [{ name: 'articles' }]));
    c.set('runtime', { search: opts.search, cache: undefined } as never);
    await next();
  });
  app.route('/api/v1/search', searchRouter);
  return app;
}

describe('GET /search', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('scopes the search index to the caller site (tenant isolation)', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(allowAll);
    allReadable();
    const search = makeSearch();
    const app = buildApp({ siteId: 'site_A', search });

    const res = await app.request('/api/v1/search?q=ha+noi&collection=articles');
    expect(res.status).toBe(200);

    // The physical index queried must be the site-scoped name, never the bare
    // collection — otherwise a tenant could read another tenant's index.
    expect(search.search).toHaveBeenCalledTimes(1);
    expect(search.search.mock.calls[0]?.[0]).toBe(searchIndexName('site_A', 'articles'));
  });

  it('returns 404 when the collection does not belong to the site', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(allowAll);
    const search = makeSearch();
    const app = buildApp({ collectionRows: [], search }); // no matching collection

    const res = await app.request('/api/v1/search?q=x&collection=other_tenant_secrets');
    expect(res.status).toBe(404);
    expect(search.search).not.toHaveBeenCalled();
  });

  it('returns 403 when the caller lacks read permission on the collection', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(null);
    const search = makeSearch();
    const app = buildApp({ search });

    const res = await app.request('/api/v1/search?q=x&collection=articles');
    expect(res.status).toBe(403);
    expect(search.search).not.toHaveBeenCalled();
  });

  it('masks hit fields the caller may not read and drops rows failing the rule', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue({
      ...allowAll,
      fields: ['title'],
    });
    // The live check finds the first item readable, the second one not.
    const check = vi.spyOn(ItemService.prototype, 'readableIds').mockResolvedValue(new Set(['a']));
    const search = makeSearch([
      { id: 'a', _title: 'Visible', title: 'Visible', secret: 'nope' },
      { id: 'b', _title: 'Hidden', title: 'Hidden', secret: 'nope' },
    ]);
    const app = buildApp({ search });

    const res = await app.request('/api/v1/search?q=x&collection=articles');
    const body = (await res.json()) as { data: Array<Record<string, unknown>> };

    expect(check).toHaveBeenCalledExactlyOnceWith('articles', ['a', 'b']);
    // Only the first row survives, and `secret` is stripped while `id` + meta + `title` remain.
    expect(body.data).toEqual([{ id: 'a', _title: 'Visible', title: 'Visible' }]);
  });

  it('returns the standard { data, meta } envelope', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(allowAll);
    allReadable();
    const app = buildApp({ search: makeSearch() });
    const res = await app.request('/api/v1/search?q=ha+noi&collection=articles');
    const body = (await res.json()) as { data: unknown[]; meta: Record<string, unknown> };
    expect(body.data).toHaveLength(1);
    expect(body.meta).toMatchObject({ collection: 'articles', totalHits: 1, query: 'ha noi' });
  });

  it('400s when q is missing', async () => {
    const app = buildApp({ search: makeSearch() });
    const res = await app.request('/api/v1/search?collection=articles');
    expect(res.status).toBe(400);
  });

  it('fans out across readable site collections when collection is omitted', async () => {
    // Per-collection authorization: both collections readable here.
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(allowAll);
    allReadable();
    const search = makeSearch();
    const app = buildApp({
      siteId: 'site_A',
      collectionRows: [{ name: 'articles' }, { name: 'pages' }],
      search,
    });

    const res = await app.request('/api/v1/search?q=ha+noi');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: unknown[]; meta: Record<string, unknown> };

    // One scoped search per readable site collection.
    expect(search.search).toHaveBeenCalledTimes(2);
    const indexNames = search.search.mock.calls.map((c) => c[0]);
    expect(indexNames).toContain(searchIndexName('site_A', 'articles'));
    expect(indexNames).toContain(searchIndexName('site_A', 'pages'));
    // Hits are tagged with their collection.
    expect(body.meta.collections).toEqual(['articles', 'pages']);
    expect((body.data[0] as { _collection?: string })._collection).toBeDefined();
  });

  it('skips collections the caller cannot read in cross-collection search', async () => {
    // 'articles' readable, 'pages' not.
    vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(
      async (collection?: string) => (collection === 'articles' ? allowAll : null),
    );
    allReadable();
    const search = makeSearch();
    const app = buildApp({
      siteId: 'site_A',
      collectionRows: [{ name: 'articles' }, { name: 'pages' }],
      search,
    });

    const res = await app.request('/api/v1/search?q=ha+noi');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { meta: Record<string, unknown> };

    // Only the readable collection is searched and reported.
    expect(search.search).toHaveBeenCalledTimes(1);
    expect(search.search.mock.calls[0]?.[0]).toBe(searchIndexName('site_A', 'articles'));
    expect(body.meta.collections).toEqual(['articles']);
  });

  it('503s when no search provider is configured', async () => {
    const app = buildApp({ search: undefined });
    const res = await app.request('/api/v1/search?q=x&collection=articles');
    expect(res.status).toBe(503);
  });

  describe('live check', () => {
    const hits = (...ids: string[]) => ids.map((id) => ({ id, _title: `secret ${id}` }));
    const engine = (list: Array<Record<string, unknown>>, totalHits = list.length) => {
      const search = makeSearch(list);
      search.search.mockResolvedValue({ hits: list, totalHits, processingTimeMs: 1 });
      return search;
    };
    type Body = { data?: Array<Record<string, unknown>>; meta: Record<string, unknown>; errors?: Array<{ code: string }> };
    const get = async (app: ReturnType<typeof buildApp>, query: string) => {
      const res = await app.request(`/api/v1/search?q=x${query}`);
      return { status: res.status, body: (await res.json()) as Body };
    };
    const grant = (over: Partial<CompiledPermission> = {}) =>
      vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue({ ...allowAll, ...over } as CompiledPermission);
    const two = [{ name: 'articles' }, { name: 'pages' }];

    it('answers 503 without hits when the check fails for the collection searched', async () => {
      grant();
      vi.spyOn(ItemService.prototype, 'readableIds').mockRejectedValue(new Error('db down'));
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const { status, body } = await get(buildApp({ search: engine(hits('a')) }), '&collection=articles');
      expect(status).toBe(503);
      expect(body.errors?.[0]?.code).toBe('SERVICE_UNAVAILABLE');
      expect(body).not.toHaveProperty('data');
    });

    it('names the collection whose check failed in a cross-collection search', async () => {
      grant();
      vi.spyOn(ItemService.prototype, 'readableIds').mockImplementation(async (collection, ids) => {
        if (collection === 'pages') throw new Error('db down');
        return new Set(ids);
      });
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { status, body } = await get(buildApp({ search: engine(hits('a')), collectionRows: two }), '');
      expect(status).toBe(200);
      expect(body.data!.map((hit) => hit._collection)).toEqual(['articles']);
      expect(body.meta).toMatchObject({ totalHits: 1, failedCollections: ['pages'], liveChecked: true });
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
    });

    it('names the collection the engine failed on, but not one that was never indexed', async () => {
      grant();
      allReadable();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const search = engine(hits('a'));
      const failing = (error: Error) =>
        search.search.mockImplementation(async (index: string) => {
          if (index.endsWith('pages')) throw error;
          return { hits: hits('a'), totalHits: 1, processingTimeMs: 1 };
        });
      const app = buildApp({ search, collectionRows: two });
      failing(new Error('connect ECONNREFUSED'));
      expect((await get(app, '')).body.meta.failedCollections).toEqual(['pages']);
      failing(Object.assign(new Error('Index not found.'), { cause: { code: 'index_not_found' } }));
      expect((await get(app, '')).body.meta).not.toHaveProperty('failedCollections');
    });

    it('never names a collection the caller cannot read', async () => {
      vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(async (name?: string) =>
        name === 'pages' ? null : allowAll);
      vi.spyOn(ItemService.prototype, 'readableIds').mockImplementation(async (collection, ids) => {
        if (collection !== 'notes') throw new Error('db down');
        return new Set(ids);
      });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const { body } = await get(buildApp({ search: engine(hits('a')), collectionRows: [...two, { name: 'notes' }] }), '');
      expect(body.meta.failedCollections).toEqual(['articles']);
    });

    it.each([
      ['the engine', async () => { throw new Error('connect ECONNREFUSED'); }, null],
      ['the check of the hits', null, async () => { throw new Error('db down'); }],
    ])('answers 503 when %s fails for every collection searched', async (_name, engineFails, checkFails) => {
      vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(async (name?: string) =>
        name === 'secret_plans' ? null : allowAll);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      allReadable();
      if (checkFails) vi.spyOn(ItemService.prototype, 'readableIds').mockImplementation(checkFails);
      const search = engine(hits('a'));
      if (engineFails) search.search.mockImplementation(engineFails);
      const { status, body } = await get(buildApp({ search, collectionRows: [...two, { name: 'secret_plans' }] }), '');
      expect(status).toBe(503);
      expect(body.errors?.[0]?.code).toBe('SERVICE_UNAVAILABLE');
      expect(body).not.toHaveProperty('data');
      expect(JSON.stringify(body)).not.toContain('secret');
    });

    it('stays 200 and empty when there was nothing to search, whatever the engine does', async () => {
      const dead = engine([]);
      dead.search.mockRejectedValue(new Error('connect ECONNREFUSED'));
      const empty = { status: 200, body: { data: [], meta: { totalHits: 0, collections: [] } } };
      // No collection the caller may read.
      vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(null);
      expect(await get(buildApp({ search: dead, collectionRows: two }), '')).toMatchObject(empty);
      // Every readable collection skipped, for a filter on a field the caller cannot read.
      grant({ fields: ['title'] });
      expect(await get(buildApp({ search: dead, collectionRows: two }), '&filter=salary%20%3D%201')).toMatchObject(empty);
      expect(dead.search).not.toHaveBeenCalled();
    });

    it('stays 200 when the only collection that did not fail was never indexed', async () => {
      grant();
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      const search = engine([]);
      search.search.mockImplementation(async (index: string) => {
        throw new Error(index.endsWith('pages') ? 'index_not_found' : 'connect ECONNREFUSED');
      });
      const { status, body } = await get(buildApp({ search, collectionRows: two }), '');
      expect(status).toBe(200);
      expect(body.meta.failedCollections).toEqual(['articles']);
    });

    it('does not run without hits', async () => {
      grant();
      const check = allReadable();
      const { body } = await get(buildApp({ search: engine([]) }), '&collection=articles');
      expect(body.data).toEqual([]);
      expect(check).not.toHaveBeenCalled();
    });

    it.each([
      ['an unrestricted caller: the engine total less the hits dropped', {}, 8],
      ['a caller with a row rule: the hits returned', { rule: { team: { _eq: 'red' } } }, 3],
      ['a caller with a field whitelist: the hits returned', { fields: ['*', '-secret'] }, 3],
    ])('total for %s', async (_name, over, total) => {
      grant(over as Partial<CompiledPermission>);
      vi.spyOn(ItemService.prototype, 'readableIds').mockResolvedValue(new Set(['a', 'c', 'e']));
      const list = ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, title: id, _title: id }));
      const { body } = await get(buildApp({ search: engine(list, 10) }), '&collection=articles');
      expect(body.data).toHaveLength(3);
      expect(body.meta).toMatchObject({ totalHits: total, liveChecked: true });
      expect(body.meta).not.toHaveProperty('dropped');
    });

    it('still answers 503 when the engine fails', async () => {
      grant();
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const search = engine([]);
      search.search.mockRejectedValue(new Error('engine down'));
      expect((await get(buildApp({ search }), '&collection=articles')).status).toBe(503);
    });
  });
});
