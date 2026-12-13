import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { collections, fields, items, retrievalChunks, settings, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider, type CacheProvider, type QueueProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { RETRIEVAL_RECONCILE_JOB, registerContentIndexingWorker } from '../content-indexing-worker';
import { itemServiceForSystem } from '../item-service-factory';
import {
  MAX_CHUNKS_PER_FIELD,
  MAX_CHUNKS_PER_ITEM,
  MAX_CHUNKS_PER_RECONCILE,
  MAX_INDEXED_FIELDS_PER_ITEM,
  MAX_TEXTS_PER_EMBED_REQUEST,
  reconcileRetrievalItem,
  reconcileRetrievalItems,
  retrievalIndexName,
  type RetrievalIndexerDeps,
} from '../retrieval-index';
import { EMBEDDING_SETTINGS_KEY } from '../embedding-quota';
import { createRetrievalIndexer } from '../retrieval-indexer';
import { RETRIEVAL_SETTINGS_KEY } from '../retrieval-policy';
import { MemorySearch } from './helpers/memory-search';

/**
 * Cost controls on document embedding (security hardening of the governed
 * retrieval indexer), against REAL PostgreSQL. The provider is the real
 * Voyage client resolved through the single AI provider seam, with `fetch`
 * stubbed: no request leaves the process, and every would-be paid call is
 * counted.
 */

const SITE = 'site_embcost_a';
const DIMS = 256;
const ENV = {
  EMBEDDING_PROVIDER: 'voyage',
  VOYAGE_API_KEY: 'test-voyage-key-not-a-credential',
  EMBEDDING_DIMENSIONS: String(DIMS),
};

interface ProviderCall { texts: string[] }

function voyageStub(calls: ProviderCall[]) {
  return vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { input: string[] };
    calls.push({ texts: body.input });
    return new Response(JSON.stringify({
      data: body.input.map((text, index) => ({
        index,
        embedding: Array.from({ length: DIMS }, (_, i) => ((text.length + i) % 7) / 7),
      })),
      usage: { total_tokens: body.input.reduce((n, t) => n + Math.ceil(t.length / 4), 0) },
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

describe.skipIf(!hasDbIntegrationUrl)('retrieval document embedding cost controls — DB integration', () => {
  let db: Database;
  let collectionId: string;
  let calls: ProviderCall[];
  let search: MemorySearch;
  let cache: CacheProvider;

  beforeAll(async () => {
    db = await connectDbIntegration('retrieval-embedding-cost');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  beforeEach(async () => {
    calls = [];
    search = new MemorySearch();
    cache = new MemoryCacheProvider();
    vi.stubGlobal('fetch', voyageStub(calls));
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'Embedding cost',
    });
    await db.insert(settings).values({
      siteId: SITE,
      key: RETRIEVAL_SETTINGS_KEY,
      value: { grants: [
        { action: 'index', dataClass: 'none' },
        { action: 'transfer', dataClass: 'none', destinationId: 'voyage' },
      ] },
    });
    collectionId = await addCollection('articles', ['title', 'body']);
  });

  async function addCollection(name: string, fieldNames: string[]): Promise<string> {
    const [row] = await db.insert(collections).values({ siteId: SITE, name, label: name }).returning();
    await db.insert(fields).values(fieldNames.map((field) => ({
      siteId: SITE, collectionId: row!.id, name: field, type: 'text', interface: 'input', classification: 'none',
    })));
    return row!.id;
  }

  async function addItem(data: Record<string, unknown>, opts: { id?: string; collection?: string } = {}): Promise<string> {
    const [row] = await db.insert(items).values({
      ...(opts.id ? { id: opts.id } : {}),
      siteId: SITE, collectionId: opts.collection ?? collectionId, status: 'published', data,
    }).returning();
    return row!.id;
  }

  function indexer(env: Record<string, string> = {}, overrides: Partial<{ search: MemorySearch | undefined; cache: CacheProvider | undefined }> = {}): RetrievalIndexerDeps {
    const engineSearch = 'search' in overrides ? overrides.search : search;
    return createRetrievalIndexer({
      db,
      ...(engineSearch ? { search: engineSearch } : {}),
      env: { ...ENV, ...env },
      runtime: { cache: 'cache' in overrides ? overrides.cache : cache } as never,
    });
  }

  const sent = () => calls.flatMap((c) => c.texts);

  // ── Finding 1(b): change detection ──────────────────────────────────────

  it('does not call the provider again when an item is re-indexed with unchanged text', async () => {
    const deps = indexer();
    const id = await addItem({ title: 'Solar panel cleaning', body: 'Rinse panels every three months.' });
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id });
    expect(calls).toHaveLength(1);
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id });
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id });
    expect(calls).toHaveLength(1);
    // The reused vectors still reach the index (positive control).
    const docs = [...search.indexes.get(retrievalIndexName(SITE, 'articles'))!.values()];
    expect(docs).toHaveLength(2);
    expect(docs.every((d) => typeof d.vectorVersion === 'string')).toBe(true);
  });

  it('re-embeds only the chunk whose text changed', async () => {
    const deps = indexer();
    const id = await addItem({ title: 'Solar panel cleaning', body: 'Rinse panels every three months.' });
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id });
    await db.update(items).set({ data: { title: 'Solar panel cleaning', body: 'Rinse panels monthly.' }, version: 1 })
      .where(and(eq(items.siteId, SITE), eq(items.id, id)));
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.texts).toEqual(['Rinse panels monthly.']);
  });

  // ── Finding 1(a): per-site budget, before the provider is called ────────

  it('refuses document embedding over the site request budget without calling the provider', async () => {
    const deps = indexer({ AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '1' });
    const first = await addItem({ title: 'First article' });
    const second = await addItem({ title: 'Second article' });
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id: first });
    expect(calls).toHaveLength(1);
    await expect(reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id: second }))
      .rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_EXCEEDED' });
    expect(calls).toHaveLength(1);
  });

  it('refuses document embedding over the site token budget without calling the provider', async () => {
    const deps = indexer({ AI_SITE_EMBEDDING_TOKENS_PER_DAY: '10' });
    const id = await addItem({ title: 'x'.repeat(400) });
    await expect(reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id }))
      .rejects.toMatchObject({ code: 'AI_EMBEDDING_BUDGET_EXCEEDED' });
    expect(calls).toHaveLength(0);
  });

  it('fails closed when quota accounting is unavailable', async () => {
    const broken: CacheProvider = Object.assign(new MemoryCacheProvider(), {
      increment: async () => { throw new Error('counter down'); },
    });
    const deps = indexer({}, { cache: broken });
    const id = await addItem({ title: 'Solar panel cleaning' });
    await expect(reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id }))
      .rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_UNAVAILABLE' });
    const missing = indexer({}, { cache: undefined });
    await expect(reconcileRetrievalItem(missing, { siteId: SITE, collection: 'articles', id }))
      .rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_UNAVAILABLE' });
    expect(calls).toHaveLength(0);
  });

  // ── Finding 2: a retried job does not pay again ──────────────────────────

  it('does not call the provider again when the index write failed and the job is retried', async () => {
    const deps = indexer();
    const id = await addItem({ title: 'Solar panel cleaning', body: 'Rinse panels every three months.' });
    search.failNextIndex = true;
    await expect(reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id })).rejects.toThrow('engine unavailable');
    expect(calls).toHaveLength(1);
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id });
    expect(calls).toHaveLength(1);
    expect(search.indexes.get(retrievalIndexName(SITE, 'articles'))!.size).toBe(2);
  });

  // ── Finding 1(c)/(d): amplification ──────────────────────────────────────

  it('embeds a bulk create in as few provider calls as the request cap allows', async () => {
    const jobs: Array<{ name: string; data: unknown }> = [];
    const queue: QueueProvider = {
      enqueue: async (_q, name, data) => { jobs.push({ name, data }); return String(jobs.length); },
      process: () => undefined,
      getStatus: async () => null,
    };
    const service = itemServiceForSystem({ db, siteId: SITE, queue }, 'test-fixture' as never);
    const payload = Array.from({ length: 40 }, (_, i) => ({ title: `Article number ${i}`, body: `Body text for article ${i}.` }));
    await service.bulk('articles', 'create', payload);

    let handler: ((job: { id: string; name: string; data: unknown; status: 'active' }) => Promise<void>) | undefined;
    registerContentIndexingWorker({
      db, search, retrieval: indexer(),
      queue: { ...queue, process: (_q: string, h: never) => { handler = h; } } as QueueProvider,
    });
    expect(handler).toBeDefined();
    for (const [i, job] of jobs.entries()) await handler!({ id: String(i), name: job.name, data: job.data, status: 'active' });

    expect(sent()).toHaveLength(80);
    // 80 texts; the provider accepts many inputs per request.
    expect(calls.length).toBeLessThanOrEqual(2);
    expect(search.indexes.get(retrievalIndexName(SITE, 'articles'))!.size).toBe(80);
    // One retrieval job for the bulk write; the 40 `search:index` jobs leave retrieval to it.
    expect(jobs.filter((j) => j.name === RETRIEVAL_RECONCILE_JOB)).toHaveLength(1);
    expect(jobs.filter((j) => j.name === 'search:index').every((j) => (j.data as { retrievalBatched?: boolean }).retrievalBatched)).toBe(true);
  });

  it('still reconciles a single write through its own search:index job (positive control)', async () => {
    const jobs: Array<{ name: string; data: unknown }> = [];
    const queue: QueueProvider = {
      enqueue: async (_q, name, data) => { jobs.push({ name, data }); return String(jobs.length); },
      process: () => undefined,
      getStatus: async () => null,
    };
    const service = itemServiceForSystem({ db, siteId: SITE, queue }, 'test-fixture' as never);
    await service.create('articles', { data: { title: 'Single write', body: 'Indexed on its own.' } });
    const indexJobs = jobs.filter((j) => j.name === 'search:index');
    expect(indexJobs).toHaveLength(1);
    expect(jobs.some((j) => j.name === RETRIEVAL_RECONCILE_JOB)).toBe(false);
    expect((indexJobs[0]!.data as { retrievalBatched?: boolean }).retrievalBatched).toBeUndefined();
    let handler: ((job: { id: string; name: string; data: unknown; status: 'active' }) => Promise<void>) | undefined;
    registerContentIndexingWorker({
      db, search, retrieval: indexer(),
      queue: { ...queue, process: (_q: string, h: never) => { handler = h; } } as QueueProvider,
    });
    await handler!({ id: '1', name: 'search:index', data: indexJobs[0]!.data, status: 'active' });
    expect(calls).toHaveLength(1);
    expect(search.indexes.get(retrievalIndexName(SITE, 'articles'))!.size).toBe(2);
  });

  it('embeds and writes a batch larger than MAX_CHUNKS_PER_RECONCILE in bounded groups', async () => {
    const ids: string[] = [];
    for (let n = 0; n < 17; n += 1) {
      const body = Array.from({ length: 64 }, (_, p) => `Item ${n} paragraph ${p}.`.padEnd(1100, '.')).join('\n\n');
      ids.push(await addItem({ title: Array.from({ length: 64 }, (_, p) => `Title ${n} part ${p}.`.padEnd(1100, '.')).join('\n\n'), body }));
    }
    const deps = indexer();
    const write = deps.search!.index.bind(deps.search!);
    let largestWrite = 0;
    deps.search!.index = async (index, documents) => {
      largestWrite = Math.max(largestWrite, documents.length);
      return write(index, documents);
    };
    const result = await reconcileRetrievalItems(deps, SITE, 'articles', ids);
    expect(result.deferred).toBeNull();
    const docs = [...search.indexes.get(retrievalIndexName(SITE, 'articles'))!.values()];
    // Two fields of MAX_CHUNKS_PER_FIELD chunks each, 17 items: more than one group.
    expect(docs).toHaveLength(17 * 2 * MAX_CHUNKS_PER_FIELD);
    expect(17 * 2 * MAX_CHUNKS_PER_FIELD).toBeGreaterThan(MAX_CHUNKS_PER_RECONCILE);
    expect(docs.every((d) => typeof d.vectorVersion === 'string')).toBe(true);
    for (const call of calls) expect(call.texts.length).toBeLessThanOrEqual(MAX_TEXTS_PER_EMBED_REQUEST);
    expect(largestWrite).toBeLessThanOrEqual(MAX_CHUNKS_PER_ITEM);
  });

  it('sends an identical text once, even across items', async () => {
    const a = await addItem({ title: 'Same boilerplate', body: 'First' });
    const b = await addItem({ title: 'Same boilerplate', body: 'Second' });
    await reconcileRetrievalItems(indexer(), SITE, 'articles', [a, b]);
    expect(calls).toHaveLength(1);
    expect(sent().sort()).toEqual(['First', 'Same boilerplate', 'Second']);
    expect(search.indexes.get(retrievalIndexName(SITE, 'articles'))!.size).toBe(4);
  });

  // ── Refusals end the job visibly, without a queue retry loop ─────────────

  function workerWith(deps: RetrievalIndexerDeps) {
    const enqueued: Array<{ name: string; data: unknown; delay?: number }> = [];
    let handler: ((job: { id: string; name: string; data: unknown; status: 'active' }) => Promise<void>) | undefined;
    const queue: QueueProvider = {
      enqueue: async (_q, name, data, options) => { enqueued.push({ name, data, delay: options?.delay }); return String(enqueued.length); },
      process: (_q, h) => { handler = h as never; },
      getStatus: async () => null,
    };
    registerContentIndexingWorker({ db, retrieval: deps, queue });
    return { enqueued, run: (name: string, data: unknown) => handler!({ id: 'j', name, data, status: 'active' }) };
  }

  it('acks a refused job and re-enqueues it once, delayed to the window reset, instead of failing it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const id = await addItem({ title: 'Deferred article' });
    const worker = workerWith(indexer({ AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '1' }));
    // Another item spends the hour's only call.
    const spender = await addItem({ title: 'Spends the hour' });
    await worker.run('search:remove', { siteId: SITE, collection: 'articles', id: spender });
    calls.length = 0;
    await expect(worker.run('search:remove', { siteId: SITE, collection: 'articles', id })).resolves.toBeUndefined();
    expect(calls).toHaveLength(0);
    expect(worker.enqueued).toEqual([{
      name: RETRIEVAL_RECONCILE_JOB,
      data: { siteId: SITE, collection: 'articles', ids: [id], attempt: 1, notBefore: expect.any(Number), waits: 0 },
      delay: expect.any(Number),
    }]);
    expect(worker.enqueued[0]!.delay!).toBeGreaterThan(0);
    // Up to the hourly window reset, plus the worker's jitter (under 300 s).
    expect(worker.enqueued[0]!.delay!).toBeLessThan(3_600_000 + 300_000);
    expect(warn.mock.calls.some(([msg, meta]) => String(msg).includes('refused by the site budget')
      && (meta as { code?: string; outcome?: string }).code === 'AI_EMBEDDING_QUOTA_EXCEEDED'
      && (meta as { outcome?: string }).outcome === 'requeued')).toBe(true);
    // The current revision is written lexically while its vectors are refused.
    const refusedDocs = [...search.indexes.get(retrievalIndexName(SITE, 'articles'))!.values()].filter((d) => d.item === id);
    expect(refusedDocs).toHaveLength(1);
    expect(refusedDocs[0]!.vectorVersion).toBeNull();

    // Later, with budget again, the deferred job indexes the item.
    const later = workerWith(indexer());
    // Delivered once its delay has passed, as the queue would.
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(Date.now() + worker.enqueued[0]!.delay! + 1000);
      await later.run(RETRIEVAL_RECONCILE_JOB, worker.enqueued[0]!.data);
    } finally {
      vi.useRealTimers();
    }
    expect(calls).toHaveLength(1);
    const filled = [...search.indexes.get(retrievalIndexName(SITE, 'articles'))!.values()].filter((d) => d.item === id);
    expect(filled).toHaveLength(1);
    expect(typeof filled[0]!.vectorVersion).toBe('string');
    expect(later.enqueued).toEqual([]);
    warn.mockRestore();
  });

  it('does not re-enqueue a call larger than the whole daily budget', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const id = await addItem({ title: 'x'.repeat(400) });
    const worker = workerWith(indexer({ AI_SITE_EMBEDDING_TOKENS_PER_DAY: '10' }));
    await expect(worker.run('search:remove', { siteId: SITE, collection: 'articles', id })).resolves.toBeUndefined();
    expect(worker.enqueued).toEqual([]);
    expect(calls).toHaveLength(0);
    warn.mockRestore();
  });

  it('lets a site tighten the embedding budget but never raise it', async () => {
    await db.insert(settings).values({ siteId: SITE, key: EMBEDDING_SETTINGS_KEY, value: { requestsPerHour: 1 } });
    const deps = indexer();
    const first = await addItem({ title: 'First' });
    const second = await addItem({ title: 'Second' });
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id: first });
    await expect(reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id: second }))
      .rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_EXCEEDED' });
    expect(calls).toHaveLength(1);

    await db.update(settings).set({ value: { requestsPerHour: 1_000_000 } })
      .where(and(eq(settings.siteId, SITE), eq(settings.key, EMBEDDING_SETTINGS_KEY)));
    cache = new MemoryCacheProvider();
    const capped = indexer({ AI_SITE_EMBEDDING_REQUESTS_PER_HOUR: '1' });
    await reconcileRetrievalItem(capped, { siteId: SITE, collection: 'articles', id: second });
    const third = await addItem({ title: 'Third' });
    await expect(reconcileRetrievalItem(capped, { siteId: SITE, collection: 'articles', id: third }))
      .rejects.toMatchObject({ code: 'AI_EMBEDDING_QUOTA_EXCEEDED' });
    expect(calls).toHaveLength(2);
  });

  it('caps the fields indexed per item and the texts sent per provider request', async () => {
    const many = Array.from({ length: 40 }, (_, i) => `f${i}`);
    const wide = await addCollection('wide', many);
    const data = Object.fromEntries(many.map((f) => [f, Array.from({ length: 40 }, (_, p) => `Paragraph ${p} of ${f}.`.padEnd(1100, '.')).join('\n\n')]));
    const id = await addItem(data, { collection: wide });
    await reconcileRetrievalItem(indexer(), { siteId: SITE, collection: 'wide', id });
    const fieldsSent = new Set(sent().map((t) => t.match(/of (f\d+)\./)?.[1]));
    expect(fieldsSent.size).toBeLessThanOrEqual(MAX_INDEXED_FIELDS_PER_ITEM);
    expect(sent()).toHaveLength(MAX_CHUNKS_PER_ITEM);
    for (const call of calls) expect(call.texts.length).toBeLessThanOrEqual(MAX_TEXTS_PER_EMBED_REQUEST);
    // Positive control: what is within the bounds is indexed, with vectors.
    const docs = [...search.indexes.get(retrievalIndexName(SITE, 'wide'))!.values()];
    expect(docs).toHaveLength(MAX_CHUNKS_PER_ITEM);
    expect(docs.every((d) => typeof d.vectorVersion === 'string')).toBe(true);
  });

  async function pgvectorAvailable(): Promise<boolean> {
    const result = await db.execute(sql`SELECT to_regclass('lumibase_retrieval_chunks') AS t`);
    const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ t: unknown }>;
    return rows[0]?.t != null;
  }

  it('reuses vectors on the pgvector engine and does not pay again after a store failure', async (ctx) => {
    if (!(await pgvectorAvailable())) ctx.skip();
    const deps = indexer({}, { search: undefined });
    const id = await addItem({ title: 'Solar panel cleaning', body: 'Rinse panels every three months.' });
    const store = deps.vectorStore!;
    const write = store.writeItem.bind(store);
    let fail = true;
    store.writeItem = async (...args) => {
      if (fail) { fail = false; throw new Error('store unavailable'); }
      return write(...args);
    };
    await expect(reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id })).rejects.toThrow('store unavailable');
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id });
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id });
    expect(calls).toHaveLength(1);
    const stored = await db.select({ vectorVersion: retrievalChunks.vectorVersion, dimensions: retrievalChunks.dimensions })
      .from(retrievalChunks).where(eq(retrievalChunks.siteId, SITE));
    expect(stored).toHaveLength(2);
    expect(stored.every((r) => r.dimensions === DIMS && r.vectorVersion?.endsWith(`@${DIMS}`))).toBe(true);
  });

  // ── Finding 3: chunk ids per collection (pgvector) ───────────────────────

  it('keeps the chunks of an item id reused in another collection (pgvector)', async (ctx) => {
    if (!(await pgvectorAvailable())) ctx.skip();
    // Item ids are unique per site (`lumibase_items` PK is (site_id, id)), so two
    // collections never hold the same id at once. They can in sequence: the id
    // is hard-deleted in one collection and reused in another before the
    // removal job of the first has run (queues deliver out of order, #857).
    const other = await addCollection('notes', ['title']);
    const deps = indexer({}, { search: undefined });
    await addItem({ title: 'Collection A plan' }, { id: 'shared-id' });
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id: 'shared-id' });
    await db.delete(items).where(and(eq(items.siteId, SITE), eq(items.id, 'shared-id')));
    await addItem({ title: 'Collection B note' }, { id: 'shared-id', collection: other });
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'notes', id: 'shared-id' });
    // The late removal job of the deleted item in `articles`.
    await reconcileRetrievalItem(deps, { siteId: SITE, collection: 'articles', id: 'shared-id' });
    const stored = await db.select({ collection: retrievalChunks.collection, itemId: retrievalChunks.itemId, text: retrievalChunks.text })
      .from(retrievalChunks).where(eq(retrievalChunks.siteId, SITE));
    expect(stored).toEqual([{ collection: 'notes', itemId: 'shared-id', text: 'Collection B note' }]);
  });
});
