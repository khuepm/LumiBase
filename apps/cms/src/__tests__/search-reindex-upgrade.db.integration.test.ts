import { execFile } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { promisify } from 'node:util';
import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { collections, fields, items, sites, type Database } from '@lumibase/database';
import { searchIndexName, type SearchProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { searchRouter } from '../routes/search';
import { itemServiceForSystem } from '../services/item-service-factory';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/** Reindexing an index that is out of date or in use, through the API and the CLI (E16 slices 1.7, 1.8). */

const SITE = 'site_e16_upgrade';
const INDEX = searchIndexName(SITE, 'posts');
type Doc = Record<string, unknown>;

class MemorySearch implements SearchProvider {
  readonly docs = new Map<string, Map<string, Doc>>();
  readonly deleted: string[] = [];
  /** Runs once, after the listing is read and before it is returned. */
  afterListing: (() => Promise<void>) | null = null;
  of(index = INDEX) {
    let docs = this.docs.get(index);
    if (!docs) this.docs.set(index, (docs = new Map()));
    return docs;
  }
  async index(index: string, documents: Doc[]) {
    for (const doc of documents) this.of(index).set(String(doc.id), structuredClone(doc));
  }
  async delete(index: string, ids: string[]) {
    this.deleted.push(...ids);
    for (const id of ids) this.of(index).delete(id);
  }
  async search() {
    return { hits: [], totalHits: 0, processingTimeMs: 0 };
  }
  async documentIds(index: string, { offset, limit }: { offset: number; limit: number }) {
    const ids = [...this.of(index).keys()];
    const page = { ids: ids.slice(offset, offset + limit), total: ids.length };
    const hook = this.afterListing;
    this.afterListing = null;
    await hook?.();
    return page;
  }
  async getIndex(index: string) {
    return { numberOfDocuments: this.of(index).size };
  }
  async configureIndex() {}
}

describe.skipIf(!hasDbIntegrationUrl)('reindexing an index in use (real PostgreSQL)', () => {
  let db: Database;
  let search: MemorySearch;
  let collectionId: string;

  const insert = (id: string, data: Doc = { title: id }) =>
    db.insert(items).values({ id, siteId: SITE, collectionId, status: 'published', data });
  const reindex = async (limit = 500) => {
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.env = {} as never;
      c.set('db', db as never);
      c.set('siteId', SITE);
      c.set('auth', { userId: null, roles: ['admin'], raw: {} } as never);
      c.set('runtime', { search } as never);
      await next();
    });
    app.route('/search', searchRouter);
    let cursor: string | null = null;
    let last: Doc;
    do {
      const res = await app.request('/search/reindex', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ collection: 'posts', cursor, limit }),
      });
      expect(res.status).toBe(200);
      last = ((await res.json()) as { data: Doc }).data;
      cursor = last.nextCursor as string | null;
    } while (cursor);
    return last;
  };
  const held = () => [...search.of().keys()].sort();

  beforeAll(async () => {
    db = await connectDbIntegration('search-reindex-upgrade');
  });
  beforeEach(async () => {
    search = new MemorySearch();
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE,
    });
    const [col] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
    collectionId = col!.id;
    await db.insert(fields).values([
      { siteId: SITE, collectionId, name: 'code', type: 'string', interface: 'input', encrypted: true },
      { siteId: SITE, collectionId, name: 'title', type: 'string', interface: 'input' },
    ]);
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  /** An index as the previous version left it: an erased item, an encrypted value, an ordinary item. */
  const outdated = async () => {
    await insert('sealed', { code: 'v0:stored', title: 'sealed' });
    await insert('plain');
    const meta = (title: string) => ({ _collection: 'posts', _title: title });
    return [
      { id: 'erased', title: 'erased', ...meta('erased') },
      { id: 'sealed', code: 'opened', title: 'sealed', ...meta('opened') },
      { id: 'plain', title: 'plain', ...meta('plain') },
    ];
  };
  const expectCurrent = (docs: Doc[]) => {
    expect(docs.map((doc) => doc.id).sort()).toEqual(['plain', 'sealed']);
    for (const doc of docs) {
      expect(doc).toMatchObject({ title: doc.id, _title: doc.id });
      expect(doc).not.toHaveProperty('code');
    }
  };

  it('through the API', async () => {
    await search.index(INDEX, await outdated());
    expect(await reindex()).toMatchObject({ orphanScan: 'complete' });
    expectCurrent([...search.of().values()]);
  });

  it('through the command line', async () => {
    await search.index(INDEX, await outdated());
    // The part of the Meilisearch HTTP API the command uses, over the in-memory index.
    const seen: string[] = [];
    const server: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk)).on('end', () => {
        const url = new URL(req.url!, 'http://engine');
        const [, , index, resource, action] = url.pathname.split('/').map(decodeURIComponent);
        const text = Buffer.concat(chunks).toString();
        const body = (text ? JSON.parse(text) : null) as never;
        seen.push(`${req.method} ${[resource, action].filter(Boolean).join('/')}`);
        void (async () => {
          let answer: unknown = { taskUid: 1, indexUid: index, status: 'enqueued', type: 'x', enqueuedAt: new Date().toISOString() };
          if (action === 'delete-batch') await search.delete(index!, body);
          else if (resource === 'documents' && req.method === 'POST') await search.index(index!, body);
          else if (resource === 'documents' && req.method === 'GET') {
            const page = await search.documentIds(index!, { offset: Number(url.searchParams.get('offset')), limit: Number(url.searchParams.get('limit')) });
            answer = { results: page.ids.map((id) => ({ id })), total: page.total };
          }
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(answer));
        })();
      });
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    try {
      const root = resolve(__dirname, '../..');
      const { stdout } = await promisify(execFile)(resolve(root, 'node_modules/.bin/tsx'), ['scripts/reindex.ts', '--site', SITE, '--collection', 'posts'], {
        cwd: root,
        env: {
          ...process.env, LUMIBASE_RUNTIME: 'docker', MEILISEARCH_API_KEY: 'test',
          MEILISEARCH_HOST: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1',
        },
      });
      expect(stdout).toContain('indexed 2 document(s)');
      expect(stdout).toContain('removed 1 document(s) without a live item');
    } finally {
      server.close();
    }
    expect(seen).toContain('GET documents');
    expectCurrent([...search.of().values()]);
  }, 60_000);

  it('keeps the document of an item created while the scan runs', async () => {
    await insert('old');
    await search.index(INDEX, [{ id: 'early', title: 'early' }]);
    search.afterListing = async () => {
      // One already listed, one not listed yet.
      await insert('early');
      await insert('late');
      await search.index(INDEX, [{ id: 'late', title: 'late' }]);
    };
    expect(await reindex()).toMatchObject({ orphanScan: 'complete', removed: 0 });
    expect(held()).toEqual(['early', 'late', 'old']);
  });

  it('an item deleted while the scan runs leaves no document', async () => {
    const ids = Array.from({ length: 9 }, (_, i) => `item-${i}`);
    for (const id of ids) await insert(id);
    search.afterListing = async () => {
      const svc = itemServiceForSystem({ db, siteId: SITE, search }, 'background-worker');
      await svc.hardDelete('posts', 'item-0'); // behind the scan
      await svc.hardDelete('posts', 'item-8'); // ahead of it
    };
    expect(await reindex(3)).toMatchObject({ orphanScan: 'complete' });
    expect(held()).toEqual(ids.slice(1, 8));
  });

  it('two reindexes at once end complete and keep every live document', async () => {
    const live = Array.from({ length: 40 }, (_, i) => `item-${String(i).padStart(2, '0')}`);
    await db.insert(items).values(live.map((id) => ({ id, siteId: SITE, collectionId, status: 'published', data: { title: id } })));
    await search.index(INDEX, Array.from({ length: 40 }, (_, i) => ({ id: `gone-${i}` })));
    const results = await Promise.all([reindex(7), reindex(7)]);
    results.forEach((last) => expect(last).toMatchObject({ orphanScan: 'complete' }));
    expect(held()).toEqual(live);
    expect(search.deleted.filter((id) => live.includes(id))).toEqual([]);
  });
});
