import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { collections, fields, items, settings, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { register } from '../../routes/metrics';
import { itemServiceForSystem } from '../item-service-factory';
import { reconcileRetrievalItems } from '../retrieval-index';
import { createRetrievalIndexer } from '../retrieval-indexer';
import { RETRIEVAL_SETTINGS_KEY, readRetrievalPolicy } from '../retrieval-policy';
import { RetrievalService, UNBUDGETED_RERANKER } from '../retrieval-service';
import { VoyageRerankProvider } from '../rerank-service';
import { MemorySearch } from './helpers/memory-search';

/**
 * Paid rerank calls are charged to a per-site budget before the provider is
 * called (security hardening of governed retrieval). Real PostgreSQL for the
 * items, settings and live authorization; the Voyage client's `fetch` is
 * stubbed and every would-be paid call is recorded. No real provider is called.
 */

const SITE_A = 'site_rrq_a';
const SITE_B = 'site_rrq_b';
const ENV = {
  RERANK_PROVIDER: 'voyage',
  VOYAGE_API_KEY: 'test-voyage-key-not-a-credential',
};

/** No lone surrogate (what `String.prototype.isWellFormed` checks). */
const wellFormed = (text: string) => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(text);

interface RerankCall { url: string; query: string; documents: string[] }

/**
 * Scores the LAST document highest, so a reranked answer is the engine order
 * reversed. Like the real API, refuses text that is not well-formed UTF-16.
 */
function voyageStub(calls: RerankCall[], usage?: (body: { query: string; documents: string[] }) => number) {
  return vi.fn(async (url: unknown, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body)) as { query: string; documents: string[] };
    calls.push({ url: String(url), query: body.query, documents: body.documents });
    if (![body.query, ...body.documents].every(wellFormed)) {
      return new Response(JSON.stringify({ detail: 'invalid text' }), { status: 400 });
    }
    return new Response(JSON.stringify({
      data: body.documents.map((_, index) => ({ index, relevance_score: (index + 1) / body.documents.length })),
      ...(usage ? { usage: { total_tokens: usage(body) } } : {}),
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
}

async function metric(name: string): Promise<string> {
  return (await register.getSingleMetricAsString(name).catch(() => '')) ?? '';
}

describe.skipIf(!hasDbIntegrationUrl)('retrieval rerank budget — DB integration', () => {
  let db: Database;
  let calls: RerankCall[];
  let search: MemorySearch;
  let cache: CacheProvider;
  let warn: ReturnType<typeof vi.spyOn>;
  const ids: Record<string, string[]> = {};

  beforeAll(async () => {
    db = await connectDbIntegration('retrieval-rerank-quota');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(inArray(sites.id, [SITE_A, SITE_B])).catch(() => undefined);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    warn.mockRestore();
  });

  async function seedSite(siteId: string, count: number) {
    await db.delete(sites).where(eq(sites.id, siteId));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: siteId, name: `Rerank ${siteId}`,
    });
    await db.insert(settings).values({
      siteId,
      key: RETRIEVAL_SETTINGS_KEY,
      value: { grants: [
        { action: 'index', dataClass: 'none' },
        { action: 'transfer', dataClass: 'none', destinationId: 'voyage' },
        { action: 'transfer', dataClass: 'internal', destinationId: 'voyage' },
      ] },
    });
    const [collection] = await db.insert(collections).values({ siteId, name: 'articles', label: 'Articles' }).returning();
    await db.insert(fields).values({
      siteId, collectionId: collection!.id, name: 'title', type: 'text', interface: 'input', classification: 'none',
    });
    const rows = await db.insert(items).values(Array.from({ length: count }, (_, i) => ({
      siteId, collectionId: collection!.id, status: 'published',
      data: { title: `solar panel note ${i}` },
    }))).returning();
    ids[siteId] = rows.map((r) => r.id);
    const indexer = createRetrievalIndexer({ db, search, env: {}, runtime: { cache } as never });
    for (let i = 0; i < count; i += 100) await reconcileRetrievalItems(indexer, siteId, 'articles', ids[siteId]!.slice(i, i + 100));
  }

  beforeEach(async () => {
    calls = [];
    search = new MemorySearch();
    cache = new MemoryCacheProvider();
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.stubGlobal('fetch', voyageStub(calls));
    await seedSite(SITE_A, 4);
    await seedSite(SITE_B, 4);
  });

  async function service(siteId: string, env: Record<string, string> = {}, counter: CacheProvider | null = cache) {
    return new RetrievalService({
      db, siteId, search,
      items: { list: (c, p) => itemServiceForSystem({ db, siteId }, 'test-fixture' as never).list(c, p as never) },
      permissions: { canAccess: async () => ({ allowed: true, fields: ['*'], filter: null }) as never },
      policy: await readRetrievalPolicy(db, siteId),
      ai: { env: { ...ENV, ...env }, ctx: { runtime: (counter ? { cache: counter } : {}) as never, requestId: null }, tenant: async () => ({ siteId, organizationId: null }) },
    });
  }

  /** The engine's order for the same query, without reranking. */
  const engineOrder = async (siteId: string, k = 4) => (await (await service(siteId))
    .retrieve({ collection: 'articles', query: 'solar panel', k })).items.map((i) => i.id);
  const reranks = () => calls.filter((c) => c.url.endsWith('/rerank'));
  const NO_COUNTER = Symbol('no counter');
  const retrieve = async (
    siteId: string,
    env: Record<string, string> = {},
    counter: CacheProvider | typeof NO_COUNTER = cache,
    k = 4,
  ) => (await service(siteId, env, counter === NO_COUNTER ? null : counter))
    .retrieve({ collection: 'articles', query: 'solar panel', k, rerank: true });

  // ── The gap: a refused budget must mean no provider call ─────────────────

  it('makes no rerank call when the site has no rerank budget (limit 0), and answers un-reranked', async () => {
    const result = await retrieve(SITE_A, { AI_SITE_RERANK_REQUESTS_PER_HOUR: '0' });
    expect(reranks()).toHaveLength(0);
    expect(result.meta.reranked).toBe(false);
    expect(result.meta.degraded).toContain('rerank-quota');
    // Engine order, every item: degraded, not an error.
    expect(result.items.map((i) => i.id)).toEqual(await engineOrder(SITE_A));
  });

  it('makes no rerank call when the daily token budget is 0', async () => {
    const result = await retrieve(SITE_A, { AI_SITE_RERANK_TOKENS_PER_DAY: '0' });
    expect(reranks()).toHaveLength(0);
    expect(result.meta.degraded).toContain('rerank-quota');
  });

  it('fails closed when quota accounting is unavailable (no counter)', async () => {
    const result = await retrieve(SITE_A, {}, NO_COUNTER);
    expect(reranks()).toHaveLength(0);
    expect(result.meta.degraded).toContain('rerank-quota');
    expect(result.items.map((i) => i.id)).toEqual(await engineOrder(SITE_A));
  });

  it('fails closed when the counter throws', async () => {
    const broken = { increment: async () => { throw new Error('counter down'); } } as unknown as CacheProvider;
    const result = await retrieve(SITE_A, {}, broken);
    expect(reranks()).toHaveLength(0);
    expect(result.meta.degraded).toContain('rerank-quota');
  });

  it('stops at the hourly request limit', async () => {
    for (let i = 0; i < 3; i += 1) await retrieve(SITE_A, { AI_SITE_RERANK_REQUESTS_PER_HOUR: '2' });
    expect(reranks()).toHaveLength(2);
  });

  it('refuses a call whose estimated tokens exceed the daily budget', async () => {
    const result = await retrieve(SITE_A, { AI_SITE_RERANK_TOKENS_PER_DAY: '5' });
    expect(reranks()).toHaveLength(0);
    expect(result.meta.degraded).toContain('rerank-quota');
  });

  it('counts every refusal in lumibase_ai_rerank_refusals_total', async () => {
    const before = await metric('lumibase_ai_rerank_refusals_total');
    const read = (text: string, code: string) => Number(new RegExp(`code="${code}"\\} (\\d+)`).exec(text)?.[1] ?? 0);
    await retrieve(SITE_A, { AI_SITE_RERANK_REQUESTS_PER_HOUR: '0' });
    await retrieve(SITE_A, {}, NO_COUNTER);
    const after = await metric('lumibase_ai_rerank_refusals_total');
    expect(read(after, 'AI_RERANK_QUOTA_EXCEEDED') - read(before, 'AI_RERANK_QUOTA_EXCEEDED')).toBe(1);
    expect(read(after, 'AI_RERANK_QUOTA_UNAVAILABLE') - read(before, 'AI_RERANK_QUOTA_UNAVAILABLE')).toBe(1);
  });

  // ── Site settings may tighten, never raise ───────────────────────────────

  it('applies a tighter site setting and ignores a looser one', async () => {
    await db.insert(settings).values({ siteId: SITE_A, key: 'aiRerank', value: { requestsPerHour: 1 } });
    await retrieve(SITE_A, { AI_SITE_RERANK_REQUESTS_PER_HOUR: '100' });
    await retrieve(SITE_A, { AI_SITE_RERANK_REQUESTS_PER_HOUR: '100' });
    expect(reranks()).toHaveLength(1);

    await db.insert(settings).values({ siteId: SITE_B, key: 'aiRerank', value: { requestsPerHour: 1000 } });
    const n = reranks().length;
    for (let i = 0; i < 3; i += 1) await retrieve(SITE_B, { AI_SITE_RERANK_REQUESTS_PER_HOUR: '1' });
    expect(reranks().length - n).toBe(1);
  });

  // ── Positive controls ─────────────────────────────────────────────────────

  it('still reranks within budget', async () => {
    const result = await retrieve(SITE_A);
    expect(reranks()).toHaveLength(1);
    expect(result.meta).toMatchObject({ reranked: true });
    expect(result.meta.degraded).toBeUndefined();
    // The stub scores the last candidate highest.
    expect(result.items.map((i) => i.id)).toEqual((await engineOrder(SITE_A)).reverse());
  });

  it("keeps sites apart: site A's spend does not touch site B's budget", async () => {
    const env = { AI_SITE_RERANK_REQUESTS_PER_HOUR: '1' };
    const a1 = await retrieve(SITE_A, env);
    const a2 = await retrieve(SITE_A, env);
    expect(a1.meta.reranked).toBe(true);
    expect(a2.meta.degraded).toContain('rerank-quota');
    const b = await retrieve(SITE_B, env);
    expect(b.meta.reranked).toBe(true);
    expect(b.items.map((i) => i.id)).toEqual((await engineOrder(SITE_B)).reverse());
    expect(reranks()).toHaveLength(2);
  });

  it('does not overshoot the limit under a concurrent burst', async () => {
    const env = { AI_SITE_RERANK_REQUESTS_PER_HOUR: '5' };
    const results = await Promise.all(Array.from({ length: 25 }, () => retrieve(SITE_A, env)));
    expect(reranks()).toHaveLength(5);
    expect(results.filter((r) => r.meta.reranked)).toHaveLength(5);
    expect(results.filter((r) => r.meta.degraded?.includes('rerank-quota'))).toHaveLength(20);
  });

  it('does not overshoot the daily token budget under a concurrent burst', async () => {
    // Measure one call's reservation, then allow exactly three.
    const one = new MemoryCacheProvider();
    vi.stubGlobal('fetch', voyageStub(calls, () => 0));
    await retrieve(SITE_A, {}, one);
    const day = Math.floor(Date.now() / 86_400_000);
    const perCall = (await one.get<number>(`rq:${SITE_A}:tok:${day}`))!;
    expect(perCall).toBeGreaterThan(0);
    calls.length = 0;
    // Provider reports no usage: settlement keeps the reservation.
    const results = await Promise.all(Array.from({ length: 10 }, () =>
      retrieve(SITE_A, { AI_SITE_RERANK_TOKENS_PER_DAY: String(perCall * 3) })));
    expect(reranks()).toHaveLength(3);
    expect(results.filter((r) => r.meta.reranked)).toHaveLength(3);
  });

  it('settles the token counter with the provider-reported usage', async () => {
    vi.stubGlobal('fetch', voyageStub(calls, () => 7));
    await retrieve(SITE_A);
    const day = Math.floor(Date.now() / 86_400_000);
    expect(await cache.get<number>(`rq:${SITE_A}:tok:${day}`)).toBe(7);
  });

  // ── Payload caps ──────────────────────────────────────────────────────────

  it('sends at most 100 documents in one rerank call', async () => {
    await seedSite(SITE_A, 160);
    const result = await retrieve(SITE_A, {}, cache, 50);
    expect(reranks()).toHaveLength(1);
    expect(reranks()[0]!.documents.length).toBe(100);
    expect(reranks()[0]!.documents.every((d) => d.length <= 1200)).toBe(true);
    expect(result.items).toHaveLength(50);
  });

  // ── Follow-up review ──────────────────────────────────────────────────────

  it('truncates the query by code point, never splitting a surrogate pair', async () => {
    const query = `${'solar '.repeat(333)}s😀 tail`; // the emoji straddles UTF-16 unit 2000
    expect(wellFormed(query.slice(0, 2000))).toBe(false);
    const result = await (await service(SITE_A)).retrieve({ collection: 'articles', query, k: 4, rerank: true });
    expect(reranks()).toHaveLength(1);
    expect(wellFormed(reranks()[0]!.query)).toBe(true);
    expect([...reranks()[0]!.query]).toHaveLength(2000);
    expect(result.meta.reranked).toBe(true);
  });

  it('degrades, and keeps the charge, when the rerank provider fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: unknown, init?: { body?: unknown }) => {
      const body = JSON.parse(String(init?.body)) as { query: string; documents: string[] };
      calls.push({ url: String(url), query: body.query, documents: body.documents });
      return new Response('upstream down', { status: 503 });
    }));
    const result = await retrieve(SITE_A);
    expect(reranks()).toHaveLength(1);
    // The cause is logged (status, never the key), not swallowed.
    expect(warn.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n')).toContain('Voyage Rerank API error 503');
    expect(result.meta.reranked).toBe(false);
    expect(result.meta.degraded).toContain('rerank-failed');
    expect(result.items.map((i) => i.id)).toEqual(await engineOrder(SITE_A));
    const day = Math.floor(Date.now() / 86_400_000);
    expect(await cache.get<number>(`rq:${SITE_A}:tok:${day}`)).toBeGreaterThan(0);
  });

  it('budgets a preset reranker unless it carries the explicit unbudgeted marker', async () => {
    const env = { AI_SITE_RERANK_REQUESTS_PER_HOUR: '0' };
    const provider = new VoyageRerankProvider({ apiKey: 'test-voyage-key-not-a-credential' });
    const build = async (reranker: unknown) => new RetrievalService({
      db, siteId: SITE_A, search,
      items: { list: (c, p) => itemServiceForSystem({ db, siteId: SITE_A }, 'test-fixture' as never).list(c, p as never) },
      permissions: { canAccess: async () => ({ allowed: true, fields: ['*'], filter: null }) as never },
      policy: await readRetrievalPolicy(db, SITE_A),
      ai: { env: { ...ENV, ...env }, ctx: { runtime: { cache } as never, requestId: null }, tenant: async () => ({ siteId: SITE_A, organizationId: null }) },
      reranker: reranker as never,
    });
    const request = { collection: 'articles', query: 'solar panel', k: 4, rerank: true } as const;
    // A preset next to `ai`, without the marker: still charged, so refused here.
    const unmarked = await (await build({ destinationId: 'voyage', provider })).retrieve(request);
    expect(reranks()).toHaveLength(0);
    expect(unmarked.meta.degraded).toContain('rerank-quota');
    // Only the explicit marker (eval harness) skips the budget.
    const marked = await (await build({ destinationId: 'voyage', provider, budget: UNBUDGETED_RERANKER })).retrieve(request);
    expect(reranks()).toHaveLength(1);
    expect(marked.meta.reranked).toBe(true);
  });
});
