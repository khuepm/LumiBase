import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { collections, fields, settings, sites, type Database } from '@lumibase/database';
import { defaultIndexSettings, type SearchIndexSettings, type SearchOptions, type SearchProvider, type SearchResult } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { itemServiceForSystem } from '../services/item-service-factory';
import { PermissionService, type CompiledPermission } from '../services/permission-service';

vi.mock('../middleware/site-admin', () => ({
  requireSiteAdmin: () => async (_c: unknown, next: () => Promise<void>) => next(),
  isSiteAdmin: async () => true,
}));

const { searchRouter } = await import('../routes/search');

/**
 * Per-language search end to end (#1164 LM7): items written through
 * ItemService, indexed, and searched through the route.
 *
 * The engine is the double below unless `MEILI_TEST_HOST` (and optionally
 * `MEILI_TEST_KEY`) points at a real Meilisearch, in which case the same
 * assertions run against it. The double mirrors what Meilisearch v1.7 does
 * with `attributesToSearchOn` on a configured index: leaf paths only (a parent
 * path does not cover nested attributes), and a name that no document of the
 * index has is refused with `invalid_search_attributes_to_search_on`.
 */

const SITE = 'site_lm7_search';

class LeafSearch implements SearchProvider {
  readonly indexes = new Map<string, Map<string, Record<string, unknown>>>();
  readonly searches: SearchOptions[] = [];
  private docs(index: string) {
    let docs = this.indexes.get(index);
    if (!docs) this.indexes.set(index, (docs = new Map()));
    return docs;
  }
  async index(index: string, documents: Record<string, unknown>[]): Promise<void> {
    for (const doc of documents) this.docs(index).set(String(doc.id), structuredClone(doc));
  }
  async delete(index: string, ids: string[]): Promise<void> {
    for (const id of ids) this.docs(index).delete(id);
  }
  async getIndex(index: string) {
    return { numberOfDocuments: this.docs(index).size };
  }
  async configureIndex(_index: string, _settings: SearchIndexSettings): Promise<void> {}
  async search<T = Record<string, unknown>>(index: string, query: string, options: SearchOptions = {}): Promise<SearchResult<T>> {
    this.searches.push(options);
    const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
    const hits: Record<string, unknown>[] = [];
    const leavesOf = (doc: Record<string, unknown>) => {
      const leaves = new Map<string, string[]>();
      const walk = (value: unknown, path: string) => {
        if (Array.isArray(value)) for (const v of value) walk(v, path);
        else if (value && typeof value === 'object') for (const [k, v] of Object.entries(value)) walk(v, path ? `${path}.${k}` : k);
        else if (value !== null && value !== undefined) leaves.set(path, [...(leaves.get(path) ?? []), String(value).toLowerCase()]);
      };
      walk(doc, '');
      return leaves;
    };
    const known = new Set([...this.docs(index).values()].flatMap((doc) => [...leavesOf(doc).keys()]));
    for (const attribute of options.attributesToSearchOn ?? []) {
      if (!known.has(attribute)) {
        throw Object.assign(new Error(`Attribute \`${attribute}\` is not searchable.`), { code: 'invalid_search_attributes_to_search_on' });
      }
    }
    // The one filter the route sends on its own: documents indexed under another language setup.
    let keep: (doc: Record<string, unknown>) => boolean = () => true;
    if (options.filter) {
      const stale = /^_l10nv NOT EXISTS OR _l10nv != "([^"]*)"$/.exec(options.filter);
      if (!stale) throw new Error(`LeafSearch: unsupported filter ${options.filter}`);
      keep = (doc) => doc._l10nv !== stale[1];
    }
    for (const doc of this.docs(index).values()) {
      if (!keep(doc)) continue;
      const leaves = leavesOf(doc);
      const searched = options.attributesToSearchOn ? options.attributesToSearchOn.flatMap((a) => leaves.get(a) ?? []) : [...leaves.values()].flat();
      const words = searched.flatMap((text) => text.split(/[^\p{L}\p{N}]+/u));
      if (terms.every((term) => words.some((word) => word.startsWith(term)))) hits.push(structuredClone(doc));
    }
    hits.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    const from = options.offset ?? 0;
    return { hits: hits.slice(from, from + (options.limit ?? hits.length)) as T[], totalHits: hits.length, processingTimeMs: 0 };
  }
}

const allowAll = {
  collection: 'posts',
  action: 'read',
  rule: null,
  fields: ['*'],
  presets: {},
  validation: {},
  sources: [{ policyId: 'p', policyName: 'P' }],
} satisfies CompiledPermission;

describe.skipIf(!hasDbIntegrationUrl)('per-language search (real PostgreSQL)', () => {
  let db: Database;
  /** Ids of the two fixture items: A has both languages, B only English. */
  let A = '';
  let B = '';
  let real: SearchProvider | null = null;
  let search: SearchProvider = new LeafSearch();
  /** A real engine indexes asynchronously. */
  const settle = () => (real ? new Promise((r) => setTimeout(r, 1500)) : Promise.resolve());

  const app = () => {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.env = {} as never;
      c.set('db', db as never);
      c.set('siteId', SITE);
      c.set('auth', { userId: 'admin_1', roles: ['admin'], raw: {} } as AppEnv['Variables']['auth']);
      c.set('runtime', { search, cache: undefined } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.route('/api/v1/search', searchRouter);
    return a;
  };
  type Hit = Record<string, unknown> & { id: string };
  const find = async (query: string) => {
    const res = await app().request(`/api/v1/search?collection=posts&${query}`);
    return { status: res.status, body: (await res.json()) as { data: Hit[]; meta: Record<string, unknown>; errors?: Array<{ code: string }> } };
  };
  const ids = async (query: string) => (await find(query)).body.data.map((h) => h.id).sort();

  beforeAll(async () => {
    db = await connectDbIntegration('search-locale');
    if (process.env.MEILI_TEST_HOST) {
      const { MeiliSearchProvider } = await import('@lumibase/runtime/docker');
      real = new MeiliSearchProvider(process.env.MEILI_TEST_HOST, process.env.MEILI_TEST_KEY);
      search = real;
      // Start from an empty index with the settings the indexer applies in production.
      await fetch(`${process.env.MEILI_TEST_HOST}/indexes/${SITE}__posts`, {
        method: 'DELETE',
        headers: process.env.MEILI_TEST_KEY ? { Authorization: `Bearer ${process.env.MEILI_TEST_KEY}` } : {},
      });
      await new Promise((r) => setTimeout(r, 1000));
      await real.configureIndex(`${SITE}__posts`, defaultIndexSettings(['title', 'sku', 'tags']));
    }
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: SITE,
      defaultLanguage: 'en',
    });
    const language = (code: string, enabled = true) => ({ code, name: code, direction: 'ltr', enabled, fallback: [] });
    await db.insert(settings).values({
      siteId: SITE,
      key: 'locales',
      value: { version: 1, languages: [language('en'), language('vi'), language('ja', false)], supported: ['en', 'vi'] },
    });
    const [col] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
    await db.insert(fields).values([
      { siteId: SITE, collectionId: col!.id, name: 'title', type: 'string', interface: 'input', translatable: true },
      { siteId: SITE, collectionId: col!.id, name: 'sku', type: 'string', interface: 'input' },
      { siteId: SITE, collectionId: col!.id, name: 'tags', type: 'json', interface: 'input-code' },
    ]);
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(allowAll);
    const svc = itemServiceForSystem({ db, siteId: SITE, search }, 'test-fixture' as never);
    A = ((await svc.create('posts', { data: { title: { en: 'Zebra crossing', vi: 'Ngựa vằn' }, sku: 'SKU-77' } })) as { id: string }).id;
    B = ((await svc.create('posts', { data: { title: { en: 'Apple pie' }, sku: 'SKU-78', tags: { color: 'crimson' } } })) as { id: string }).id;
    await settle();
  });

  afterEach(() => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(allowAll);
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  it('a term present in one language is found for that language and not for another', async () => {
    expect(await ids('q=vằn&locale=vi')).toEqual([A]);
    expect(await ids('q=vằn&locale=en')).toEqual([]);
    expect(await ids('q=zebra&locale=en')).toEqual([A]);
    // The item has its own Vietnamese title, so its English one is not what a Vietnamese reader gets.
    expect(await ids('q=zebra&locale=vi')).toEqual([]);
  });

  it('a language with no value is searched through its fallback', async () => {
    expect(await ids('q=apple&locale=vi')).toEqual([B]);
  });

  it('without a locale every language matches, as before', async () => {
    expect(await ids('q=vằn')).toEqual([A]);
    expect(await ids('q=zebra')).toEqual([A]);
  });

  it('fields that are not translatable are searched in any language, nested JSON included', async () => {
    expect(await ids('q=SKU&locale=vi')).toEqual([A, B].sort());
    expect(await ids('q=crimson&locale=vi')).toEqual([B]);
  });

  it('hits come back in the reader language and never carry the indexing attributes', async () => {
    const vi = (await find('q=apple&locale=vi')).body;
    expect(vi.meta.locale).toBe('vi');
    expect(vi.data[0]).toMatchObject({ id: B, title: 'Apple pie', _title: 'Apple pie', sku: 'SKU-78' });
    const own = (await find('q=vằn&locale=vi')).body.data[0]!;
    expect(own.title).toBe('Ngựa vằn');
    expect(own._title).toBe('Ngựa vằn');
    const plain = (await find('q=zebra')).body;
    expect(plain.meta.locale).toBeUndefined();
    expect(plain.data[0]!.title).toEqual({ en: 'Zebra crossing', vi: 'Ngựa vằn' });
    for (const hit of [...vi.data, own, ...plain.data]) {
      for (const key of ['_l10n', '_lang', '_flat']) expect(key in hit).toBe(false);
    }
  });

  it('an unknown or disabled language is refused', async () => {
    for (const locale of ['de', 'ja']) {
      const { status, body } = await find(`q=x&locale=${locale}`);
      expect(status).toBe(400);
      expect(body.errors?.[0]?.code).toBe('LOCALE_NOT_SUPPORTED');
    }
  });

  it('a caller who cannot read the field does not search it', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue({ ...allowAll, fields: ['*', '-title'] });
    expect(await ids('q=vằn&locale=vi')).toEqual([]);
    const { status } = await find('q=x&locale=vi&filter=' + encodeURIComponent('_l10n.vi.title = "Ngựa vằn"'));
    expect(status).toBe(403);
  });

  it('an index built before per-language search answers no hits and asks for a reindex', async () => {
    // Put the documents back the way an older version indexed them.
    await search.index(`${SITE}__posts`, [
      { id: A, _collection: 'posts', _title: A, title: { en: 'Zebra crossing', vi: 'Ngựa vằn' }, sku: 'SKU-77' },
      { id: B, _collection: 'posts', _title: B, title: { en: 'Apple pie' }, sku: 'SKU-78' },
    ]);
    await settle();
    if (real) return; // A real engine keeps the leaves it has already seen; the double forgets them.
    const { status, body } = await find('q=apple&locale=vi');
    expect(status).toBe(200);
    expect(body.data).toEqual([]);
    expect(body.meta.reindexRequired).toEqual(['posts']);
    // Without a locale the old documents are still searched.
    expect(await ids('q=apple')).toEqual([B]);
  });

  it('older documents still ask for a reindex once one document was written again (LM-07)', async () => {
    // An index built before per-language search, then one item edited: the
    // edited document has the per-language leaves, so the engine no longer
    // refuses the search and the older documents simply do not match.
    await search.index(`${SITE}__posts`, [
      { id: A, _collection: 'posts', _title: A, title: { en: 'Zebra crossing', vi: 'Ngựa vằn' }, sku: 'SKU-77' },
      { id: B, _collection: 'posts', _title: B, title: { en: 'Apple pie' }, sku: 'SKU-78' },
    ]);
    await settle();
    const svc = itemServiceForSystem({ db, siteId: SITE, search }, 'test-fixture' as never);
    await svc.patch('posts', A, { data: { sku: 'SKU-77' } });
    await settle();
    const { status, body } = await find('q=apple&locale=vi');
    expect(status).toBe(200);
    expect(body.data).toEqual([]);
    expect(body.meta.reindexRequired).toEqual(['posts']);
    // The cross-collection search reports it too.
    const all = await app().request(`/api/v1/search?q=apple&locale=vi`);
    expect(((await all.json()) as { meta: Record<string, unknown> }).meta.reindexRequired).toEqual(['posts']);
    // A fully rebuilt index is fresh again.
    await svc.patch('posts', B, { data: { sku: 'SKU-78' } });
    await settle();
    const fresh = await find('q=apple&locale=vi');
    expect(fresh.body.data.map((h) => h.id)).toEqual([B]);
    expect(fresh.body.meta.reindexRequired).toBeUndefined();
  });

  it('reindex pages through the collection and rebuilds the documents', async () => {
    await search.delete(`${SITE}__posts`, [A, B]);
    // A document whose item was deleted without leaving the index (LM-07):
    // the reindex cannot rewrite it, so it must remove it.
    await search.index(`${SITE}__posts`, [{ id: 'orphan_1', _collection: 'posts', _title: 'orphan_1', title: { en: 'Apple ghost' }, sku: 'X' }]);
    await settle();
    expect(await ids('q=apple&locale=vi')).toEqual([]);
    const post = async (body: unknown) => {
      const res = await app().request('/api/v1/search/reindex', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, {} as never);
      return { status: res.status, body: (await res.json()) as { data: { indexed: number; nextCursor: string | null } } };
    };
    const first = await post({ collection: 'posts', limit: 1 });
    const [firstId, secondId] = [A, B].sort((x, y) => (x < y ? -1 : 1));
    expect(first.body.data.indexed).toBe(1);
    expect([A, B]).toContain(first.body.data.nextCursor);
    const second = await post({ collection: 'posts', limit: 1, cursor: first.body.data.nextCursor });
    expect(second.body.data.indexed).toBe(1);
    expect(new Set([first.body.data.nextCursor, second.body.data.nextCursor])).toEqual(new Set([firstId, secondId]));
    const last = await post({ collection: 'posts', limit: 1, cursor: second.body.data.nextCursor });
    expect(last.body.data).toMatchObject({ indexed: 0, removed: 1 });
    // An engine that lists its documents is checked page by page; the double ends here.
    let cursor = last.body.data.nextCursor;
    if (!real) expect(cursor).toBeNull();
    while (cursor) cursor = (await post({ collection: 'posts', limit: 1, cursor })).body.data.nextCursor;
    await settle();
    expect(await ids('q=apple&locale=vi')).toEqual([B]);
    expect((await find('q=apple&locale=vi')).body.meta.reindexRequired).toBeUndefined();
    expect(await ids('q=ghost')).toEqual([]);
    expect((await post({ collection: 'nope' })).status).toBe(404);
    expect((await post({})).status).toBe(400);
  });
});
