import { Hono } from 'hono';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { collections, fields, items, sites, type Database } from '@lumibase/database';
import { searchIndexName, type SearchOptions, type SearchProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { searchRouter } from '../routes/search';

/** A finished reindex leaves no document without a live item (E16 slice 1.8). */

const A = 'site_e16_orphans_a';
const B = 'site_e16_orphans_b';
const INDEX = searchIndexName(A, 'posts');

type Doc = Record<string, unknown>;
type Page = { indexed: number; failed?: number; nextCursor: string | null; removed?: number; orphanScan?: string };

/**
 * Searching never reaches past the engine's 1000 results; listing documents does.
 * With `lag`, a delete takes effect after that many further listings; with
 * `batch`, all accepted deletes take effect together, before every n-th listing.
 */
class PagedSearch implements SearchProvider {
  readonly docs = new Map<string, Map<string, Doc>>();
  readonly listings: Array<{ index: string; offset: number; limit: number }> = [];
  readonly deleted: Array<{ index: string; ids: string[] }> = [];
  lag = 0;
  batch = 0;
  failDelete = false;
  failIndex = false;
  private pending: Array<{ due: number; index: string; ids: string[] }> = [];
  of(index: string) {
    let docs = this.docs.get(index);
    if (!docs) this.docs.set(index, (docs = new Map()));
    return docs;
  }
  settle(all = true) {
    for (const p of this.pending) if (all || p.due <= this.listings.length) for (const id of p.ids) this.of(p.index).delete(id);
    this.pending = all ? [] : this.pending.filter((p) => p.due > this.listings.length);
  }
  async index(index: string, documents: Doc[]) {
    if (this.failIndex) throw new Error('index refused');
    for (const doc of documents) this.of(index).set(String(doc.id), doc);
  }
  async delete(index: string, ids: string[]) {
    if (this.failDelete) throw new Error('delete refused');
    this.deleted.push({ index, ids });
    this.pending.push({ due: this.listings.length + this.lag, index, ids });
    if (this.batch === 0) this.settle(false);
  }
  async search<T = Doc>(index: string, _query: string, options: SearchOptions = {}) {
    const hits = [...this.of(index).values()].slice(0, 1000).slice(options.offset ?? 0).slice(0, options.limit ?? 20);
    return { hits: hits as T[], totalHits: Math.min(this.of(index).size, 1000), processingTimeMs: 0 };
  }
  documentIds?: NonNullable<SearchProvider['documentIds']> = async (index, { offset, limit }) => {
    if (this.batch === 0) this.settle(false);
    else if (this.listings.length % this.batch === 0) this.settle();
    this.listings.push({ index, offset, limit });
    if (!this.docs.has(index)) throw Object.assign(new Error('Index not found.'), { code: 'index_not_found' });
    const ids = [...this.of(index).keys()];
    return { ids: ids.slice(offset, offset + limit), total: ids.length };
  };
  async getIndex(index: string) {
    return { numberOfDocuments: this.of(index).size };
  }
  async configureIndex() {}
}

describe.skipIf(!hasDbIntegrationUrl)('reindex and documents without a live item (real PostgreSQL)', () => {
  let db: Database;
  let search: PagedSearch;
  const collectionIds = new Map<string, string>();

  const call = async (body: Doc) => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.env = {} as never;
      c.set('db', db as never);
      c.set('siteId', A);
      c.set('auth', { userId: null, roles: ['admin'], raw: {} } as never);
      c.set('runtime', { search } as never);
      await next();
    });
    app.route('/search', searchRouter);
    const res = await app.request('/search/reindex', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ collection: 'posts', ...body }),
    });
    return { status: res.status, body: (await res.json()) as { data: Page; errors?: Array<{ code: string }> } };
  };
  /** Follow the cursor to its end, as every client does. */
  const reindex = async (limit?: number) => {
    const pages: Page[] = [];
    let cursor: string | null = null;
    do {
      const { status, body } = await call({ cursor, limit });
      expect(status).toBe(200);
      pages.push(body.data);
      cursor = body.data.nextCursor;
    } while (cursor && pages.length < 200);
    const last = pages.at(-1)!;
    expect(last.nextCursor).toBeNull();
    pages.slice(0, -1).forEach((page) => expect(page).not.toHaveProperty('orphanScan'));
    return { pages, last, removed: pages.reduce((sum, page) => sum + (page.removed ?? 0), 0) };
  };
  const insert = async (ids: string[], siteId = A, deletedAt: Date | null = null) => {
    for (let at = 0; at < ids.length; at += 500) {
      await db.insert(items).values(
        ids.slice(at, at + 500).map((id) => ({ id, siteId, collectionId: collectionIds.get(siteId)!, status: 'published', data: { title: id }, deletedAt })),
      );
    }
  };
  const seedDocs = (ids: string[], index = INDEX) => ids.forEach((id) => search.of(index).set(id, { id, title: `old ${id}` }));
  const held = (index = INDEX) => [...search.of(index).keys()].sort();

  beforeAll(async () => {
    db = await connectDbIntegration('search-reindex-orphans');
  });
  beforeEach(async () => {
    search = new PagedSearch();
    await db.delete(sites).where(inArray(sites.id, [A, B]));
    for (const siteId of [A, B]) {
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: siteId, name: siteId,
      });
      const [col] = await db.insert(collections).values({ siteId, name: 'posts' }).returning();
      collectionIds.set(siteId, col!.id);
      await db.insert(fields).values({ siteId, collectionId: col!.id, name: 'title', type: 'string', interface: 'input' });
    }
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(inArray(sites.id, [A, B])).catch(() => undefined);
  });

  it('removes the documents of deleted, erased and unknown items, in a collection without languages', async () => {
    await insert(['live-1', 'live-2', 'erased']);
    await insert(['trashed'], A, new Date());
    seedDocs(['live-1', 'live-2', 'erased', 'trashed', 'never-existed']);
    await db.delete(items).where(and(eq(items.siteId, A), eq(items.id, 'erased')));
    const { pages, last } = await reindex();
    expect(pages).toHaveLength(1);
    expect(last).toMatchObject({ indexed: 2, removed: 3, orphanScan: 'complete' });
    expect(held()).toEqual(['live-1', 'live-2']);
    expect(search.of(INDEX).get('live-1')).toMatchObject({ title: 'live-1' });
  });

  /** 2 500 documents, 1 200 without an item, in runs that differ from page to page. */
  const large = async () => {
    const all = Array.from({ length: 2500 }, (_, i) => `doc-${String(i).padStart(4, '0')}`);
    const orphans = all.filter((_, i) => (i < 1000 ? i % 5 < 1 : i % 3 < 2));
    const live = all.filter((id) => !orphans.includes(id));
    expect(orphans).toHaveLength(1200);
    await insert(live);
    seedDocs(all);
    return live;
  };

  it('reaches every document of an index larger than one search result', async () => {
    const live = await large();
    const { last, removed } = await reindex(500);
    expect(last.orphanScan).toBe('complete');
    expect(removed).toBe(1200);
    expect(held()).toEqual(live);
    // 2 500 documents in five pages, then one pass over the 1 300 left. Each at most `limit` ids.
    expect(search.listings.map((l) => l.limit).every((limit) => limit === 500)).toBe(true);
    expect(search.listings).toHaveLength(5 + 3);
  });

  it.each([
    { lag: 1 }, { lag: 4 }, { batch: 2 }, { batch: 3 },
  ])('does the same when the engine applies deletes later: %o', async (mode) => {
    const live = await large();
    Object.assign(search, mode);
    const { last } = await reindex(500);
    expect(last.orphanScan).toBe('complete');
    search.settle();
    expect(held()).toEqual(live);
    expect(search.deleted.flatMap((d) => d.ids).filter((id) => live.includes(id))).toEqual([]);
  });

  it('one listing per request', async () => {
    await large();
    let cursor: string | null = null;
    do {
      const before = search.listings.length;
      const { body }: { body: { data: Page } } = await call({ cursor, limit: 500 });
      const listed = search.listings.length - before;
      expect(listed).toBe(cursor?.startsWith('orphans:') || body.data.removed !== undefined ? 1 : 0);
      cursor = body.data.nextCursor;
    } while (cursor);
  });

  it('checks an index that shrinks during the scan again', async () => {
    const ids = Array.from({ length: 30 }, (_, i) => `doc-${String(i).padStart(2, '0')}`);
    await insert(ids.slice(0, 29));
    seedDocs(ids); // doc-29 has no item
    const list = search.documentIds!;
    let calls = 0;
    search.documentIds = async (index, options) => {
      // Another writer takes out documents of earlier pages: doc-29 moves in front of the offset.
      if (++calls === 3) for (const id of ids.slice(0, 12)) search.of(index).delete(id);
      return list(index, options);
    };
    const { last, removed } = await reindex(10);
    expect(last.orphanScan).toBe('complete');
    expect(removed).toBe(1);
    expect(held()).not.toContain('doc-29');
  });

  it('says so when the index never settles', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout'], shouldAdvanceTime: true, advanceTimeDelta: 500 });
    try {
      await insert(['doc-1', 'doc-2', 'doc-3']);
      seedDocs(['doc-1', 'doc-2', 'doc-3', 'gone']);
      search.lag = 10_000;
      expect((await reindex(2)).last.orphanScan).toBe('partial');
      expect(held()).toEqual(['doc-1', 'doc-2', 'doc-3', 'gone']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps to its own site', async () => {
    await insert(['mine']);
    await insert(['theirs'], B);
    // A row of site B that names the collection of site A.
    await db.insert(items).values({ id: 'stray', siteId: B, collectionId: collectionIds.get(A)!, status: 'published', data: {} });
    const other = searchIndexName(B, 'posts');
    seedDocs(['mine', 'theirs', 'stray', 'gone']);
    seedDocs(['mine', 'theirs', 'gone'], other);
    expect((await reindex()).last).toMatchObject({ removed: 3, orphanScan: 'complete' });
    expect(held()).toEqual(['mine']);
    expect(held(other)).toEqual(['gone', 'mine', 'theirs']);
    expect(new Set([...search.listings, ...search.deleted].map((l) => l.index))).toEqual(new Set([INDEX]));
  });

  it('keeps to its own collection', async () => {
    const [pages] = await db.insert(collections).values({ siteId: A, name: 'pages' }).returning();
    await db.insert(items).values({ id: 'a-page', siteId: A, collectionId: pages!.id, status: 'published', data: {} });
    await insert(['mine']);
    seedDocs(['mine', 'a-page']);
    await reindex();
    expect(held()).toEqual(['mine']);
  });

  it.each(['nope', 'b__posts'])('the scan needs a collection of the site (%s)', async (collection) => {
    const index = searchIndexName(A, collection);
    seedDocs(['one', 'two'], index);
    for (const cursor of [null, 'orphans:0:0:0:0', 'orphans:1:1:0:2']) {
      const { status, body } = await call({ collection, cursor });
      expect(status).toBe(404);
      expect(body.errors![0]!.code).toBe('NOT_FOUND');
    }
    expect(held(index)).toEqual(['one', 'two']);
    expect(search.listings).toEqual([]);
    expect(search.deleted).toEqual([]);
  });

  it('a removal the engine refuses is not a success, and the same call finishes it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await insert(['mine']);
    seedDocs(['mine', 'gone']);
    search.failDelete = true;
    const refused = await call({});
    expect(refused.status).toBe(503);
    expect(refused.body.errors![0]!.code).toBe('SERVICE_UNAVAILABLE');
    search.failDelete = false;
    expect((await call({})).body.data).toMatchObject({ removed: 1, orphanScan: 'complete' });
    vi.restoreAllMocks();
  });

  it('counts the items the engine did not accept', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await insert(['one', 'two']);
    const accept = search.index.bind(search);
    vi.spyOn(search, 'index').mockImplementation(async (index, docs) => {
      if (docs.some((doc) => doc.id === 'one')) throw new Error('refused');
      return accept(index, docs);
    });
    expect(await call({})).toMatchObject({ status: 200, body: { data: { indexed: 1, failed: 1 } } });
    vi.restoreAllMocks();
  });

  it('a page of which no item was accepted is not a success, and the same cursor continues', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await insert(['a', 'b', 'c', 'd']);
    const first = await call({ limit: 2 });
    const cursor = first.body.data!.nextCursor;
    expect(first.body.data).toMatchObject({ indexed: 2 });
    search.failIndex = true;
    const refused = await call({ cursor, limit: 2 });
    expect(refused.status).toBe(503);
    expect(refused.body.errors![0]!.code).toBe('SERVICE_UNAVAILABLE');
    search.failIndex = false;
    expect((await call({ cursor, limit: 2 })).body.data).toMatchObject({ indexed: 2 });
    vi.restoreAllMocks();
  });

  it('a collection that was never indexed is complete', async () => {
    expect((await reindex()).last).toMatchObject({ indexed: 0, removed: 0, orphanScan: 'complete' });
  });

  it('a provider that cannot list its documents answers partial', async () => {
    await insert(['mine']);
    seedDocs(['mine', 'gone']);
    search.documentIds = undefined;
    expect((await reindex()).last).toMatchObject({ removed: 0, orphanScan: 'partial' });
  });
});
