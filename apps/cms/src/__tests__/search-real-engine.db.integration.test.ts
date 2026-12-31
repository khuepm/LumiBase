import { eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { collections, fields, items, sites, type Database } from '@lumibase/database';
import { searchIndexName, type SearchProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { searchRouter } from '../routes/search';
import { ErasureService } from '../services/erasure-service';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * Reindex and erasure against a real Meilisearch (E16), which applies writes
 * and deletes after accepting them. Set `MEILI_TEST_HOST` (and `MEILI_TEST_KEY`
 * when it has a master key), as for `search-locale`; the version in use is the
 * one of `docker/docker-compose.yml`.
 */
const HOST = process.env.MEILI_TEST_HOST;
const SITE = 'site_e16_real_engine';
const INDEX = searchIndexName(SITE, 'posts');
const LIVE = 1_300;
const ORPHANS = 1_200;

describe.skipIf(!hasDbIntegrationUrl)('search index on a real engine (real PostgreSQL)', () => {
  describe.skipIf(!HOST)('Meilisearch at MEILI_TEST_HOST (skipped when it is not set)', { timeout: 120_000 }, () => {
    let db: Database;
    let search: SearchProvider & Required<Pick<SearchProvider, 'documentIds'>>;
    let collectionId: string;

    const dropIndex = () =>
      fetch(`${HOST}/indexes/${INDEX}`, {
        method: 'DELETE',
        headers: process.env.MEILI_TEST_KEY ? { Authorization: `Bearer ${process.env.MEILI_TEST_KEY}` } : {},
      });
    /** The ids the engine holds, once it has applied everything up to `count` documents. */
    const settled = async (count: number) => {
      await expect
        .poll(async () => (await search.documentIds(INDEX, { offset: 0, limit: 1 }).catch(() => ({ total: -1 }))).total, { timeout: 30_000, interval: 100 })
        .toBe(count);
      return (await search.documentIds(INDEX, { offset: 0, limit: 5_000 })).ids.sort();
    };
    const insert = (ids: string[]) =>
      db.insert(items).values(ids.map((id) => ({ id, siteId: SITE, collectionId, status: 'published', data: { title: id } })));

    beforeAll(async () => {
      db = await connectDbIntegration('search-real-engine');
      const { MeiliSearchProvider } = await import('@lumibase/runtime/docker');
      search = new MeiliSearchProvider(HOST!, process.env.MEILI_TEST_KEY) as unknown as typeof search;
    });
    beforeEach(async () => {
      await dropIndex();
      await db.delete(sites).where(eq(sites.id, SITE));
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE,
      });
      const [col] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
      collectionId = col!.id;
      await db.insert(fields).values({ siteId: SITE, collectionId, name: 'title', type: 'string', interface: 'input' });
    });
    afterAll(async () => {
      if (!db) return;
      await dropIndex();
      await db.delete(sites).where(eq(sites.id, SITE));
    });

    it('a reindex keeps every live document and no other, above 1000 documents', async () => {
      const live = Array.from({ length: LIVE }, (_, i) => `live-${String(i).padStart(4, '0')}`);
      await insert(live);
      await search.index(INDEX, [...live, ...Array.from({ length: ORPHANS }, (_, i) => `gone-${i}`)].map((id) => ({ id, title: id })));
      await settled(LIVE + ORPHANS);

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
      let last: { nextCursor: string | null; orphanScan?: string };
      do {
        const res = await app.request('/search/reindex', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ collection: 'posts', cursor, limit: 500 }),
        });
        expect(res.status).toBe(200);
        last = ((await res.json()) as { data: typeof last }).data;
        cursor = last.nextCursor;
      } while (cursor);
      expect(last.orphanScan).toBe('complete');
      expect(await settled(LIVE)).toEqual(live);
    });

    it('an erasure removes the documents of its items only', async () => {
      await insert(['erased', 'kept']);
      await search.index(INDEX, ['erased', 'kept'].map((id) => ({ id, title: id })));
      await settled(2);
      const service = new ErasureService({ db, siteId: SITE, search });
      const request = await service.create({ collection: 'posts', filter: { title: 'erased' } });
      await service.confirm(request!.id);
      expect(await service.execute(request!.id)).toMatchObject({ search: { removed: 1, failed: 0 } });
      expect(await settled(1)).toEqual(['kept']);
    });
  });
});
