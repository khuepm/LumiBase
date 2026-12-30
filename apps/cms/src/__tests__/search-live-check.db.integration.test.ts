import { Hono } from 'hono';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { collections, fields, items, settings, sites, type Database } from '@lumibase/database';
import { searchIndexName, type SearchOptions, type SearchProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { searchRouter } from '../routes/search';
import { itemServiceForPrincipal, itemServiceForSystem } from '../services/item-service-factory';
import type { MagicContext } from '../services/permission-dsl';
import { PermissionService, type CompiledPermission } from '../services/permission-service';

/**
 * Search returns the items the items API returns to the same caller, whatever
 * state the index is in (E16 G1-T2). The control of every case is
 * `ItemService.list` under the same grant.
 */

const A = 'site_e16_live_a';
const B = 'site_e16_live_b';

type Doc = Record<string, unknown>;

/** Matches every document that contains the query; writes can be made to fail. */
class MemorySearch implements SearchProvider {
  readonly docs = new Map<string, Map<string, Doc>>();
  failIndex = false;
  failDelete = false;
  private of(index: string) {
    let docs = this.docs.get(index);
    if (!docs) this.docs.set(index, (docs = new Map()));
    return docs;
  }
  async index(index: string, documents: Doc[]) {
    if (this.failIndex) throw new Error('index refused');
    for (const doc of documents) this.of(index).set(String(doc.id), structuredClone(doc));
  }
  async delete(index: string, ids: string[]) {
    if (this.failDelete) throw new Error('delete refused');
    for (const id of ids) this.of(index).delete(id);
  }
  async search<T = Doc>(index: string, query: string, options: SearchOptions = {}) {
    if (options.filter) return { hits: [] as T[], totalHits: 0, processingTimeMs: 0 };
    const hits = [...this.of(index).values()].filter((doc) => JSON.stringify(doc).toLowerCase().includes(query.toLowerCase()));
    const from = options.offset ?? 0;
    return { hits: structuredClone(hits.slice(from, from + (options.limit ?? 20))) as T[], totalHits: hits.length, processingTimeMs: 0 };
  }
  async getIndex(index: string) {
    return { numberOfDocuments: this.of(index).size };
  }
  async configureIndex() {}
}

const grant = (over: Partial<CompiledPermission> = {}) =>
  ({
    collection: 'posts', action: 'read', rule: null, fields: ['*'], presets: {}, validation: {},
    sources: [{ policyId: 'p', policyName: 'P' }], ...over,
  }) as CompiledPermission;

describe.skipIf(!hasDbIntegrationUrl)('search agrees with the items API (real PostgreSQL)', () => {
  let db: Database;
  let search: MemorySearch;

  const app = () => {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.env = {} as never;
      c.set('db', db as never);
      c.set('siteId', A);
      c.set('auth', { userId: 'reader', roles: [], raw: {} } as unknown as AppEnv['Variables']['auth']);
      c.set('runtime', { search, cache: undefined } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.route('/api/v1/search', searchRouter);
    return a;
  };
  const find = async (query = '&collection=posts') => {
    const res = await app().request(`/api/v1/search?q=needle${query}`);
    expect(res.status).toBe(200);
    return (await res.json()) as { data: Doc[]; meta: Doc };
  };
  const ids = async (query?: string) => (await find(query)).data.map((hit) => hit.id as string).sort();
  const listed = async () => {
    const svc = itemServiceForPrincipal({ db, siteId: A }, {
      userId: 'reader', siteId: A, roleId: null, user: { id: 'reader' }, ip: null, headers: {}, apiKey: null,
    } as unknown as MagicContext);
    return (await svc.list('posts', { limit: 200 })).data.map((row) => (row as { id: string }).id).sort();
  };
  /** The collection's search, the cross-collection search and the items API all answer `expected`. */
  const expectEverywhere = async (expected: string[]) => {
    expect(await listed()).toEqual([...expected].sort());
    expect(await ids()).toEqual([...expected].sort());
    expect(await ids('')).toEqual([...expected].sort());
  };
  const allow = (over: Partial<CompiledPermission> = {}) =>
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(grant(over));
  const writer = (siteId = A) => itemServiceForSystem({ db, siteId, search }, 'background-worker');
  const create = async (data: Doc, over: Doc = {}, siteId = A, collection = 'posts') =>
    ((await writer(siteId).create(collection, { data: { title: 'needle', ...data }, ...over })) as { id: string }).id;
  const document = (id: string): Doc => ({ id, _collection: 'posts', _title: 'needle', title: 'needle' });

  beforeAll(async () => {
    db = await connectDbIntegration('search-live-check');
  });
  beforeEach(async () => {
    search = new MemorySearch();
    await db.delete(sites).where(inArray(sites.id, [A, B]));
    for (const siteId of [A, B]) {
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: siteId, name: siteId,
      });
      for (const name of ['posts', 'pages']) {
        const [col] = await db.insert(collections).values({ siteId, name }).returning();
        await db.insert(fields).values([
          { siteId, collectionId: col!.id, name: 'title', type: 'string', interface: 'input' },
          { siteId, collectionId: col!.id, name: 'team', type: 'string', interface: 'input' },
        ]);
      }
    }
    allow();
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    if (db) await db.delete(sites).where(inArray(sites.id, [A, B])).catch(() => undefined);
  });

  it('an item that left the row rule while indexing failed', async () => {
    const moved = await create({ team: 'red' });
    const kept = await create({ team: 'red' });
    allow({ rule: { team: { _eq: 'red' } } as never });
    await expectEverywhere([moved, kept]);
    search.failIndex = true;
    await writer().patch('posts', moved, { data: { team: 'blue' } });
    await expectEverywhere([kept]);
  });

  it.each([
    ['without a rule', {}],
    ['with a rule', { rule: { team: { _eq: 'red' } } as never }],
  ])('a soft-deleted item whose document could not be removed, for a caller %s', async (_name, over) => {
    const gone = await create({ team: 'red' });
    const kept = await create({ team: 'red' });
    allow(over);
    search.failDelete = true;
    await writer().softDelete('posts', gone);
    await expectEverywhere([kept]);
  });

  it('a hard-deleted item whose document could not be removed', async () => {
    const gone = await create({});
    const kept = await create({});
    search.failDelete = true;
    await writer().hardDelete('posts', gone);
    await expectEverywhere([kept]);
  });

  it.each([
    { status: { _eq: 'published' } },
    { status: { _neq: 'draft' } },
    { status: { _nin: ['draft'] } },
  ])('a rule on a system column: %j', async (rule) => {
    const published = await create({}, { status: 'published' });
    await create({}, { status: 'draft' });
    allow({ rule: rule as never });
    await expectEverywhere([published]);
  });

  it('a `status` key inside the data is not the status of the item', async () => {
    const id = await create({}, { status: 'draft' });
    await db.update(items).set({ data: { title: 'needle', status: 'published' } }).where(eq(items.id, id));
    await search.index(searchIndexName(A, 'posts'), [{ ...document(id), status: 'published' }]);
    allow({ rule: { status: { _eq: 'published' } } as never });
    await expectEverywhere([]);
    allow({ rule: { status: { _eq: 'draft' } } as never });
    await expectEverywhere([id]);
  });

  it('a document naming an item of another site or another collection', async () => {
    const kept = await create({});
    const elsewhere = await create({}, {}, B);
    const page = await create({}, {}, A, 'pages');
    await search.index(searchIndexName(A, 'posts'), [document(elsewhere), document(page), { ...document('x'), id: null }]);
    expect(await listed()).toEqual([kept]);
    expect(await ids()).toEqual([kept]);
    // Across collections the page comes from its own index only.
    expect((await find('')).data.map((hit) => `${hit._collection}:${hit.id}`).sort()).toEqual([`pages:${page}`, `posts:${kept}`].sort());
  });

  it('keeps masking the fields of the hits that remain', async () => {
    const moved = await create({ team: 'red' });
    const kept = await create({ team: 'red' });
    allow({ fields: ['title'], rule: { team: { _eq: 'red' } } as never });
    search.failIndex = true;
    await writer().patch('posts', moved, { data: { team: 'blue' } });
    const { data } = await find();
    expect(data).toHaveLength(1);
    expect(data[0]).toMatchObject({ id: kept, title: 'needle', _title: 'needle' });
    expect(Object.keys(data[0]!).filter((key) => !['id', '_collection', '_title', '_updatedAt', 'title'].includes(key))).toEqual([]);
  });

  it('searching in a language', async () => {
    const language = (code: string) => ({ code, name: code, direction: 'ltr', enabled: true, fallback: [] });
    await db.insert(settings).values({
      siteId: A, key: 'locales', value: { version: 1, languages: [language('en'), language('vi')], supported: ['en', 'vi'] },
    });
    await db.update(fields).set({ translatable: true }).where(sql`site_id = ${A} AND name = 'title'`);
    const gone = await create({ title: { en: 'needle', vi: 'needle' } });
    const kept = await create({ title: { en: 'needle', vi: 'needle' } });
    expect(await ids('&collection=posts&locale=vi')).toEqual([gone, kept].sort());
    search.failDelete = true;
    await writer().softDelete('posts', gone);
    expect(await ids('&collection=posts&locale=vi')).toEqual([kept]);
    expect(await ids('&locale=vi')).toEqual([kept]);
  });

  it('the total of a restricted caller counts only the hits returned', async () => {
    await create({ team: 'red' });
    for (let i = 0; i < 3; i++) await create({ team: 'blue' });
    allow({ rule: { team: { _eq: 'red' } } as never });
    for (const query of ['&collection=posts', '']) {
      const { data, meta } = await find(query);
      expect(data).toHaveLength(1);
      expect(meta.totalHits).toBe(1);
      expect(meta).not.toHaveProperty('dropped');
    }
  });
});
