import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import { collections, fields, items, settings, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider, type CacheProvider, type QueueProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { RETRIEVAL_RECONCILE_JOB, registerContentIndexingWorker } from '../content-indexing-worker';
import { itemServiceForSystem } from '../item-service-factory';
import { reconcileRetrievalItems, retrievalIndexName, type RetrievalIndexerDeps } from '../retrieval-index';
import { createRetrievalIndexer } from '../retrieval-indexer';
import { RETRIEVAL_SETTINGS_KEY, readRetrievalPolicy } from '../retrieval-policy';
import { RetrievalService } from '../retrieval-service';
import { MemorySearch } from './helpers/memory-search';

/**
 * What an embedding budget refusal does to the index and to the queue
 * (follow-up review of the embedding budget). Real PostgreSQL; the Voyage
 * client's `fetch` is stubbed and every would-be paid call is counted.
 */

const SITE = 'site_embref_a';
const DIMS = 256;
const ENV = {
  EMBEDDING_PROVIDER: 'voyage',
  VOYAGE_API_KEY: 'test-voyage-key-not-a-credential',
  EMBEDDING_DIMENSIONS: String(DIMS),
};

interface ProviderCall { texts: string[]; inputType?: string }

function voyageStub(calls: ProviderCall[]) {
  return vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { input: string[]; input_type?: string };
    calls.push({ texts: body.input, inputType: body.input_type });
    return new Response(JSON.stringify({
      data: body.input.map((text, index) => ({
        index,
        embedding: Array.from({ length: DIMS }, (_, i) => ((text.length + i) % 7) / 7),
      })),
      usage: { total_tokens: body.input.reduce((n, t) => n + Math.ceil(t.length / 4), 0) },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

type Handler = (job: { id: string; name: string; data: unknown; status: 'active' }) => Promise<void>;

describe.skipIf(!hasDbIntegrationUrl)('retrieval embedding refusals — DB integration', () => {
  let db: Database;
  let collectionId: string;
  let calls: ProviderCall[];
  let search: MemorySearch;
  let cache: CacheProvider;
  let warn: ReturnType<typeof vi.spyOn>;

  beforeAll(async () => {
    db = await connectDbIntegration('retrieval-embedding-refusal');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  beforeEach(async () => {
    calls = [];
    search = new MemorySearch();
    cache = new MemoryCacheProvider();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', voyageStub(calls));
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'Embedding refusal',
    });
    await db.insert(settings).values({
      siteId: SITE,
      key: RETRIEVAL_SETTINGS_KEY,
      value: { grants: [
        { action: 'index', dataClass: 'none' },
        { action: 'transfer', dataClass: 'none', destinationId: 'voyage' },
        { action: 'transfer', dataClass: 'internal', destinationId: 'voyage' },
      ] },
    });
    const [row] = await db.insert(collections).values({ siteId: SITE, name: 'articles', label: 'Articles' }).returning();
    collectionId = row!.id;
    await db.insert(fields).values(['title', 'body'].map((name) => ({
      siteId: SITE, collectionId, name, type: 'text', interface: 'input', classification: 'none',
    })));
  });

  async function addItem(data: Record<string, unknown>): Promise<string> {
    const [row] = await db.insert(items).values({ siteId: SITE, collectionId, status: 'published', data }).returning();
    return row!.id;
  }

  function indexer(env: Record<string, string> = {}, counter: CacheProvider | undefined = cache): RetrievalIndexerDeps {
    return createRetrievalIndexer({ db, search, env: { ...ENV, ...env }, runtime: { cache: counter } as never });
  }

  function worker(deps: RetrievalIndexerDeps, opts: { failRetrievalEnqueue?: boolean } = {}) {
    const enqueued: Array<{ name: string; data: unknown; delay?: number }> = [];
    let handler: Handler | undefined;
    const queue: QueueProvider = {
      enqueue: async (_q, name, data, options) => {
        if (opts.failRetrievalEnqueue && name === RETRIEVAL_RECONCILE_JOB) throw new Error('queue down');
        enqueued.push({ name, data, delay: options?.delay });
        return String(enqueued.length);
      },
      process: (_q, h) => { handler = h as never; },
      getStatus: async () => null,
    };
    registerContentIndexingWorker({ db, retrieval: deps, queue });
    return { queue, enqueued, run: (name: string, data: unknown) => handler!({ id: 'j', name, data, status: 'active' }) };
  }

  const docs = () => [...(search.indexes.get(retrievalIndexName(SITE, 'articles'))?.values() ?? [])];

  // ── 1. Deferral is bounded ────────────────────────────────────────────────

  it('drops a refusal when the hourly request limit is 0, like a zero daily budget', async () => {
    const id = await addItem({ title: 'Kill switch' });
    for (const env of [{ AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '0' }, { AI_SITE_EMBEDDING_TOKENS_PER_DAY: '0' }] as Array<Record<string, string>>) {
      const w = worker(indexer(env));
      await expect(w.run('search:remove', { siteId: SITE, collection: 'articles', id })).resolves.toBeUndefined();
      expect(w.enqueued).toEqual([]);
    }
    expect(calls).toHaveLength(0);
  });

  it('stops re-enqueueing after a bounded number of attempts when accounting stays unavailable', async () => {
    const broken: CacheProvider = Object.assign(new MemoryCacheProvider(), {
      increment: async () => { throw new Error('counter down'); },
    });
    const id = await addItem({ title: 'No counter' });
    const w = worker(indexer({}, broken));
    await w.run('search:remove', { siteId: SITE, collection: 'articles', id });
    let delivered = 0;
    while (w.enqueued.length > delivered && delivered < 50) {
      const job = w.enqueued[delivered]!;
      delivered += 1;
      await w.run(job.name, job.data);
    }
    expect(delivered).toBeGreaterThan(0);
    expect(delivered).toBeLessThanOrEqual(5);
    expect(calls).toHaveLength(0);
  });

  it('keeps one pending deferral per item however often it is written', async () => {
    const id = await addItem({ title: 'Edited in a loop' });
    const w = worker(indexer({ AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '1' }));
    const other = await addItem({ title: 'Spends the hour' });
    await w.run('search:remove', { siteId: SITE, collection: 'articles', id: other });
    for (let i = 0; i < 5; i += 1) {
      await db.update(items).set({ data: { title: `Edited in a loop ${i}` }, version: i + 1 }).where(eq(items.id, id));
      await w.run('search:remove', { siteId: SITE, collection: 'articles', id });
    }
    const deferred = w.enqueued.filter((j) => j.name === RETRIEVAL_RECONCILE_JOB);
    expect(deferred).toHaveLength(1);
    // Spread, not all at the window boundary: the delay carries jitter on top of the reset.
    expect(deferred[0]!.delay).toBeGreaterThan(0);
  });

  // ── 2. A refusal degrades, it does not delete ─────────────────────────────

  it('still indexes the current revision lexically when the budget refuses its vectors', async () => {
    const id = await addItem({ title: 'Solar panel cleaning', body: 'Rinse panels every three months.' });
    const w = worker(indexer({ AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '0' }));
    await w.run('search:remove', { siteId: SITE, collection: 'articles', id });
    expect(calls).toHaveLength(0);
    const indexed = docs();
    expect(indexed).toHaveLength(2);
    expect(indexed.every((d) => d.revision === 0 && d.vectorVersion === null)).toBe(true);

    // And retrieval still finds it.
    const service = new RetrievalService({
      db, siteId: SITE, search,
      items: { list: (c, p) => itemServiceForSystem({ db, siteId: SITE }, 'test-fixture' as never).list(c, p as never) },
      permissions: { canAccess: async () => ({ allowed: true, fields: ['*'], filter: null }) as never },
      policy: await readRetrievalPolicy(db, SITE),
    });
    const result = await service.retrieve({ collection: 'articles', query: 'solar panels', k: 3 });
    expect(result.items.map((i) => i.id)).toEqual([id]);
  });

  it('keeps cached vectors and embeds the rest later when a batch is refused mid-way', async () => {
    const cached = await addItem({ title: 'Already embedded' });
    await reconcileRetrievalItems(indexer(), SITE, 'articles', [cached]);
    expect(calls).toHaveLength(1);
    await db.update(items).set({ version: 1 }).where(eq(items.id, cached));
    const fresh = await addItem({ title: 'Not yet embedded' });
    const refused = await reconcileRetrievalItems(indexer({ AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '1' }), SITE, 'articles', [cached, fresh]);
    expect(calls).toHaveLength(1);
    expect(refused.deferred?.ids).toEqual([fresh]);
    const byItem = new Map(docs().map((d) => [d.item, d]));
    expect(byItem.get(cached)).toMatchObject({ revision: 1, vectorVersion: `voyage-4-lite@${DIMS}` });
    expect(byItem.get(fresh)).toMatchObject({ revision: 0, vectorVersion: null });
  });

  it('still reconciles a bulk write when its batch job cannot be enqueued', async () => {
    const jobs: Array<{ name: string; data: unknown }> = [];
    let failed = 0;
    const queue: QueueProvider = {
      enqueue: async (_q, name, data) => {
        if (name === RETRIEVAL_RECONCILE_JOB && (data as { ids: string[] }).ids.length > 1) {
          failed += 1;
          throw new Error('payload refused');
        }
        jobs.push({ name, data });
        return String(jobs.length);
      },
      process: () => undefined,
      getStatus: async () => null,
    };
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await itemServiceForSystem({ db, siteId: SITE, queue }, 'test-fixture' as never)
      .bulk('articles', 'create', [{ title: 'Bulk one' }, { title: 'Bulk two' }]);
    error.mockRestore();
    expect(failed).toBeGreaterThan(0);
    const w = worker(indexer());
    for (const job of jobs) await w.run(job.name, job.data);
    expect(new Set(docs().map((d) => d.item)).size).toBe(2);
  });

  // ── 3. Query embedding is charged too ─────────────────────────────────────

  it('charges query embedding to the site budget and falls back to lexical when refused', async () => {
    const id = await addItem({ title: 'Solar panel cleaning' });
    await reconcileRetrievalItems(indexer(), SITE, 'articles', [id]);
    const before = calls.length;
    const service = async (counter: CacheProvider | undefined, env: Record<string, string>) => new RetrievalService({
      db, siteId: SITE, search,
      items: { list: (c, p) => itemServiceForSystem({ db, siteId: SITE }, 'test-fixture' as never).list(c, p as never) },
      permissions: { canAccess: async () => ({ allowed: true, fields: ['*'], filter: null }) as never },
      policy: await readRetrievalPolicy(db, SITE),
      ai: { env: { ...ENV, ...env }, ctx: { runtime: { cache: counter } as never, requestId: null }, tenant: async () => ({ siteId: SITE, organizationId: null }) },
    });
    // Allowed: one query-embedding call, charged.
    const ok = await (await service(cache, {})).retrieve({ collection: 'articles', query: 'solar', k: 2, mode: 'hybrid' });
    expect(calls.slice(before).map((c) => c.inputType)).toEqual(['query']);
    expect(ok.items.map((i) => i.id)).toEqual([id]);
    // Refused (limit 0) and unavailable (no counter): no provider call, lexical answer.
    for (const [counter, env] of [[cache, { AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '0' }], [undefined, {}]] as const) {
      const n = calls.length;
      const result = await (await service(counter, env)).retrieve({ collection: 'articles', query: 'solar', k: 2, mode: 'hybrid' });
      expect(calls.length).toBe(n);
      expect(result.meta.degraded).toContain('query-embedding-quota');
      expect(result.items.map((i) => i.id)).toEqual([id]);
    }
  });
});
