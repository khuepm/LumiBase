import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { auditLog, collections, erasureRequests, fields, items, settings, sites, type Database } from '@lumibase/database';
import { EnvKeyProvider, searchIndexName, type QueueProvider, type SearchProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import type { AppEnv } from '../env';
import { adminErasureRouter } from '../routes/admin-erasure';
import { itemServiceForSystem } from '../services/item-service-factory';
import { dbCurrentItemReader, processSearchIndexJob, type SearchIndexJob } from '../services/content-indexing-worker';
import { ErasureService } from '../services/erasure-service';
import { sweepRetention } from '../services/scheduler-worker';

/**
 * Erasure, retention hard-delete and crypto-shredding take the item's document
 * out of the search engine, and a removal the engine did not confirm is
 * reported (E16 slice 1.5).
 */

const SITE = 'site_e16_erasure';
const INDEX = searchIndexName(SITE, 'patients');
const KEY = Buffer.alloc(32, 41).toString('base64');

class MemorySearch implements SearchProvider {
  readonly docs = new Map<string, Map<string, Record<string, unknown>>>();
  failDelete = false;
  async index(index: string, documents: Record<string, unknown>[]) {
    const docs = this.docs.get(index) ?? new Map<string, Record<string, unknown>>();
    this.docs.set(index, docs);
    for (const doc of documents) docs.set(String(doc.id), doc);
  }
  async delete(index: string, ids: string[]) {
    if (this.failDelete) throw new Error('engine down');
    for (const id of ids) this.docs.get(index)?.delete(id);
  }
  async search() {
    return { hits: [], totalHits: 0, processingTimeMs: 0 };
  }
  async getIndex(index: string) {
    return { numberOfDocuments: this.docs.get(index)?.size ?? 0 };
  }
  async configureIndex() {}
  has(id: string) {
    return this.docs.get(INDEX)?.has(id) ?? false;
  }
}

describe.skipIf(!hasDbIntegrationUrl)('search removal on erasure and retention (real PostgreSQL)', () => {
  let db: Database;
  let search: MemorySearch;
  const keyProvider = new EnvKeyProvider(new Map([['v0', KEY]]), 'v0');

  beforeAll(async () => {
    db = await connectDbIntegration('search-erasure');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });
  beforeEach(async () => {
    search = new MemorySearch();
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(auditLog).where(eq(auditLog.siteId, SITE)).catch(() => undefined);
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE,
    });
    const [col] = await db.insert(collections).values({ siteId: SITE, name: 'patients' }).returning();
    await db.insert(fields).values([
      { siteId: SITE, collectionId: col!.id, name: 'title', type: 'string', interface: 'input' },
      { siteId: SITE, collectionId: col!.id, name: 'ssn', type: 'string', interface: 'input', encrypted: true },
    ]);
    await db.insert(settings).values({ siteId: SITE, key: 'encryption.envelope', value: { enabled: true } });
  });

  const create = async (title: string) =>
    (await itemServiceForSystem({ db, siteId: SITE, search, keyProvider }, 'background-worker').create('patients', {
      data: { title, ssn: `ssn-${title}` },
    })) as { id: string };
  const erasure = (deps: { search?: SearchProvider; queue?: QueueProvider } = { search }) =>
    new ErasureService({ db, siteId: SITE, ...deps });
  const confirmed = async (svc: ErasureService, title: string) => {
    const request = await svc.create({ collection: 'patients', filter: { title } });
    await svc.confirm(request!.id);
    return request!.id;
  };
  const retention = (action: string) =>
    db.insert(settings).values({
      siteId: SITE,
      key: 'retention.policies',
      value: { policies: [{ collection: 'patients', maxAgeDays: 30, action }] },
    });
  const audit = async (event: string) =>
    (await db.select().from(auditLog).where(and(eq(auditLog.siteId, SITE), eq(auditLog.event, event)))).map(
      (row) => row.metadata as Record<string, unknown>,
    );
  const backdate = (id: string) =>
    db.update(items).set({ createdAt: new Date(Date.now() - 40 * 86_400_000) }).where(eq(items.id, id));

  for (const action of ['hard_delete', 'crypto_shred'] as const) {
    it(`erasure (${action}) removes the document`, async () => {
      const { id } = await create('ann');
      const other = await create('bob');
      expect(search.has(id)).toBe(true);
      const svc = erasure();
      const done = await svc.execute(await confirmed(svc, 'ann'), action);
      expect(done!.status).toBe('completed');
      expect(search.has(id)).toBe(false);
      expect(search.has(other.id)).toBe(true);
    });

    it(`retention (${action}) removes the document`, async () => {
      const { id } = await create('ann');
      await backdate(id);
      await retention(action);
      expect(await sweepRetention({ db, search, scope: { include: [SITE] } })).toBe(1);
      expect(search.has(id)).toBe(false);
      expect(await audit('retention_applied')).toHaveLength(1);
    });
  }

  const fakeQueue = (fail = false) => {
    const jobs: Array<{ name: string; data: Record<string, unknown> }> = [];
    return {
      jobs,
      queue: {
        enqueue: async (_queue: string, name: string, data: Record<string, unknown>) => {
          if (fail) throw new Error('queue down');
          jobs.push({ name, data });
          return 'job';
        },
      } as unknown as QueueProvider,
    };
  };

  it.each(['hard_delete', 'crypto_shred'] as const)(
    'erasure (%s) with the engine down: rows erased, request failed, executing again finishes it',
    async (action) => {
      const { id } = await create('ann');
      const svc = erasure();
      const request = await confirmed(svc, 'ann');
      search.failDelete = true;
      const first = await svc.execute(request, action);
      expect(first).toMatchObject({ status: 'failed', completedAt: null, recordCount: 1, search: { removed: 0, queued: 0, skipped: 0, failed: 1 } });
      const [row] = await db.select().from(items).where(eq(items.id, id));
      expect(row?.dekWrapped ?? null).toBeNull();
      expect(row === undefined).toBe(action === 'hard_delete');
      expect((await audit('data_erased'))[0]).toMatchObject({ recordCount: 1, search: { failed: 1, failedIds: [id] } });

      // Still down: the request keeps the id.
      expect(await svc.execute(request)).toMatchObject({ status: 'failed', search: { failed: 1 } });
      search.failDelete = false;
      const done = await svc.execute(request);
      expect(done).toMatchObject({ status: 'completed', recordCount: 1, search: { removed: 1, failed: 0 } });
      expect(done!.completedAt).toBeInstanceOf(Date);
      expect(done!.scope).not.toHaveProperty('searchPending');
      expect(search.has(id)).toBe(false);
      expect(await audit('erasure_search_retried')).toHaveLength(2);
      await expect(svc.execute(request)).rejects.toMatchObject({ code: 'INVALID_STATE' });
    },
  );

  it('a retry only removes documents: rows that match the filter by then are kept, and the evidence is not rewritten', async () => {
    await create('ann');
    const svc = erasure();
    const request = await confirmed(svc, 'ann');
    const [before] = await db.select().from(erasureRequests).where(eq(erasureRequests.id, request));
    const { subjectHash } = before!;
    expect(subjectHash).toBeTruthy();
    search.failDelete = true;
    expect(await svc.execute(request)).toMatchObject({ status: 'failed', recordCount: 1, subjectHash });
    search.failDelete = false;
    const later = await create('ann');
    expect(await svc.execute(request)).toMatchObject({ status: 'completed', recordCount: 1, subjectHash });
    expect(await db.select().from(items).where(eq(items.id, later.id))).toHaveLength(1);
    expect(search.has(later.id)).toBe(true);
    const erased = await audit('data_erased');
    expect(erased).toHaveLength(1);
    expect(erased[0]).toMatchObject({ recordCount: 1 });
  });

  it.each(['hard_delete', 'crypto_shred'] as const)('erasure (%s) leaves the index of another site alone', async (action) => {
    const { id } = await create('ann');
    const other = searchIndexName('site_e16_other', 'patients');
    await search.index(other, [{ id }]);
    const svc = erasure();
    await svc.execute(await confirmed(svc, 'ann'), action);
    expect(search.has(id)).toBe(false);
    expect(search.docs.get(other)!.has(id)).toBe(true);
  });

  it('a retry removes the document when the id is in use in another collection only', async () => {
    const { id } = await create('ann');
    const svc = erasure();
    const request = await confirmed(svc, 'ann');
    search.failDelete = true;
    await svc.execute(request);
    search.failDelete = false;
    const [visits] = await db.insert(collections).values({ siteId: SITE, name: 'visits' }).returning();
    await db.insert(items).values({ id, siteId: SITE, collectionId: visits!.id, status: 'draft', data: {} });
    expect(await svc.execute(request)).toMatchObject({ status: 'completed', search: { removed: 1, failed: 0 } });
    expect(search.has(id)).toBe(false);
  });

  it('a retry leaves the document of a new item that took the id', async () => {
    const { id } = await create('ann');
    const svc = erasure();
    const request = await confirmed(svc, 'ann');
    search.failDelete = true;
    await svc.execute(request);
    search.failDelete = false;
    const [col] = await db.select().from(collections).where(eq(collections.siteId, SITE));
    await db.insert(items).values({ id, siteId: SITE, collectionId: col!.id, status: 'draft', data: { title: 'new' } });
    await search.index(INDEX, [{ id, title: 'new' }]);
    expect(await svc.execute(request)).toMatchObject({ status: 'completed' });
    expect(search.has(id)).toBe(true);
  });

  it('retention with the engine down: rows go, and the audit entry lists the ids', async () => {
    const { id } = await create('ann');
    await backdate(id);
    await retention('hard_delete');
    search.failDelete = true;
    expect(await sweepRetention({ db, search, scope: { include: [SITE] } })).toBe(1);
    expect(await db.select().from(items).where(eq(items.id, id))).toHaveLength(0);
    expect(await audit('retention_applied')).toMatchObject([{ search: { removed: 0, failed: 1, failedIds: [id] } }]);
  });

  it('asks the engine and the queue; a refused job counts as not confirmed', async () => {
    const { id } = await create('ann');
    const good = fakeQueue();
    let svc = erasure({ search, queue: good.queue });
    expect(await svc.execute(await confirmed(svc, 'ann'))).toMatchObject({ status: 'completed', search: { removed: 1 } });
    expect(good.jobs).toEqual([{ name: 'search:remove', data: { siteId: SITE, collection: 'patients', id } }]);

    await create('bob');
    svc = erasure({ search, queue: fakeQueue(true).queue });
    expect(await svc.execute(await confirmed(svc, 'bob'))).toMatchObject({ status: 'failed', search: { failed: 1 } });

    await create('cat');
    svc = erasure({ queue: good.queue });
    expect(await svc.execute(await confirmed(svc, 'cat'))).toMatchObject({ status: 'completed', search: { queued: 1 } });
  });

  it('the admin route hands the engine and the queue of the runtime to the service', async () => {
    const { id } = await create('ann');
    const { queue, jobs } = fakeQueue();
    const app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.env = { MEILISEARCH_HOST: 'http://search.test' } as never;
      c.set('db', db as never);
      c.set('siteId', SITE);
      c.set('auth', { userId: null, roles: ['admin'], raw: {} } as never);
      c.set('runtime', { search, queue } as never);
      await next();
    });
    app.route('/erasure', adminErasureRouter);
    const post = async (path: string, body: unknown = {}) => {
      const res = await app.request(`/erasure${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      return ((await res.json()) as { data: Record<string, unknown> }).data;
    };
    const request = await post('', { scope: { collection: 'patients', filter: { title: 'ann' } } });
    await post(`/${request.id}/confirm`);
    expect(await post(`/${request.id}/execute`)).toMatchObject({ status: 'completed', search: { removed: 1, failed: 0 } });
    expect(search.has(id)).toBe(false);
    expect(jobs).toHaveLength(1);
  });

  it('an index job that outlives the key of its record does not bring the document back', async () => {
    const { queue, jobs } = fakeQueue();
    const { id } = (await itemServiceForSystem({ db, siteId: SITE, queue, keyProvider }, 'background-worker').create('patients', {
      data: { title: 'ann', ssn: 'ssn-ann' },
    })) as { id: string };
    const job = jobs.find((j) => j.name === 'search:index')!.data as unknown as SearchIndexJob;
    const run = () => processSearchIndexJob(search, job, new Set(), dbCurrentItemReader(db));
    await run();
    expect(search.has(id)).toBe(true);
    const svc = erasure();
    await svc.execute(await confirmed(svc, 'ann'), 'crypto_shred');
    await run();
    expect(search.has(id)).toBe(false);
  });
});
