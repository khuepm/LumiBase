import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Database } from '@lumibase/database';
import { register } from '../../routes/metrics';
import type { CompiledPermission } from '../permission-service';
import { syncItemChunks, type IndexableField } from '../retrieval-index';
import { defaultRetrievalGrants, type RetrievalPolicy } from '../retrieval-policy';
import { RetrievalService, UNBUDGETED_RERANKER, truncateCodePoints } from '../retrieval-service';
import { RERANK_TIMEOUT_MS, VoyageRerankProvider } from '../rerank-service';
import { MemorySearch } from './helpers/memory-search';

/**
 * What a failing rerank provider does to a retrieval (no database): the answer
 * keeps the engine order with `degraded: ['rerank-failed']`, the cause is
 * logged and counted, and a hung provider times out instead of hanging.
 */

const SITE = 'site_rerank_fail';
const COLLECTION = 'articles';
const FIELDS: IndexableField[] = [{ name: 'title', type: 'string', classification: 'none', encrypted: false, searchable: true }];
const ROWS = ['a1', 'a2', 'a3'].map((id, i) => ({ id, version: 1, status: 'published', data: { title: `solar panel note ${i}` } }));
const permission = { collection: COLLECTION, action: 'read', rule: null, fields: ['*'], presets: {}, validation: {}, sources: [] } as unknown as CompiledPermission;
const policy: RetrievalPolicy = {
  siteId: SITE, indexDestination: null, semanticRatio: 0.5,
  grants: [
    ...defaultRetrievalGrants(SITE),
    { siteId: SITE, dataClass: 'none', action: 'transfer', destinationId: 'voyage' },
    { siteId: SITE, dataClass: 'internal', action: 'transfer', destinationId: 'voyage' },
  ],
};

async function failures(reason: string): Promise<number> {
  const text = (await register.getSingleMetricAsString('lumibase_ai_rerank_failures_total').catch(() => '')) ?? '';
  return Number(new RegExp(`reason="${reason}"\\} (\\d+)`).exec(text)?.[1] ?? 0);
}

describe('rerank provider failures', () => {
  let warn: ReturnType<typeof vi.spyOn>;
  let search: MemorySearch;
  beforeEach(async () => {
    warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    search = new MemorySearch();
    for (const row of ROWS) {
      await syncItemChunks(search, { siteId: SITE, collection: COLLECTION, itemId: row.id, version: row.version, status: row.status, data: row.data }, FIELDS, policy);
    }
  });
  afterEach(() => warn.mockRestore());

  const service = (fetchImpl: typeof fetch, timeoutMs?: number) => new RetrievalService({
    db: {} as Database, siteId: SITE, search,
    items: { list: async (_c, params) => ({ data: ROWS.filter((r) => ((params.filter as { id: { _in: string[] } }).id._in).includes(r.id)) }) },
    permissions: { canAccess: async () => permission },
    policy,
    loadFields: async () => ({ collectionId: 'c', fields: FIELDS }),
    reranker: {
      destinationId: 'voyage',
      provider: new VoyageRerankProvider({ apiKey: 'test-key-not-a-credential', fetchImpl, ...(timeoutMs ? { timeoutMs } : {}) }),
      budget: UNBUDGETED_RERANKER,
    },
  });
  const request = { collection: COLLECTION, query: 'solar panel', k: 3, rerank: true } as const;
  const engineOrder = async () => (await service(vi.fn() as unknown as typeof fetch)
    .retrieve({ collection: COLLECTION, query: 'solar panel', k: 3 })).items.map((i) => i.id);

  it('degrades on a refused key, logs the status (never the key) and counts it', async () => {
    const before = await failures('auth');
    const result = await service(vi.fn(async () => new Response('{"detail":"bad key"}', { status: 401 })) as unknown as typeof fetch).retrieve(request);
    expect(result.meta.reranked).toBe(false);
    expect(result.meta.degraded).toEqual(['rerank-failed']);
    expect(result.items.map((i) => i.id)).toEqual(await engineOrder());
    const logged = warn.mock.calls.map((c: unknown[]) => c.join(' ')).join('\n');
    expect(logged).toContain('Voyage Rerank API error 401');
    expect(logged).not.toContain('test-key-not-a-credential');
    expect(await failures('auth') - before).toBe(1);
  });

  it('counts server errors and invalid answers apart', async () => {
    const server = await failures('server');
    await service(vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch).retrieve(request);
    expect(await failures('server') - server).toBe(1);
    const invalid = await failures('invalid');
    await service(vi.fn(async () => new Response('{"data":[{"index":99,"relevance_score":1}]}', { status: 200 })) as unknown as typeof fetch).retrieve(request);
    expect(await failures('invalid') - invalid).toBe(1);
  });

  it('times out a hung provider and degrades instead of hanging', async () => {
    expect(RERANK_TIMEOUT_MS).toBeGreaterThan(0);
    const hung = vi.fn((_url: unknown, init?: { signal?: AbortSignal }) => new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal!.reason));
    }));
    const before = await failures('timeout');
    const started = Date.now();
    const result = await service(hung as unknown as typeof fetch, 50).retrieve(request);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(hung.mock.calls[0]![1]?.signal).toBeInstanceOf(AbortSignal);
    expect(result.meta.degraded).toEqual(['rerank-failed']);
    expect(await failures('timeout') - before).toBe(1);
  });
});

describe('truncateCodePoints', () => {
  it('keeps short text as is and counts code points, not UTF-16 units', () => {
    expect(truncateCodePoints('abc', 5)).toBe('abc');
    expect(truncateCodePoints('abcdef', 3)).toBe('abc');
    expect(truncateCodePoints('ab😀cd', 3)).toBe('ab😀');
    expect(truncateCodePoints('😀😀😀', 2)).toBe('😀😀');
    expect(truncateCodePoints('ă😀', 0)).toBe('');
  });

  it('never leaves a lone surrogate', () => {
    const text = `${'x'.repeat(1999)}😀tail`;
    const cut = truncateCodePoints(text, 2000);
    expect(cut.endsWith('😀')).toBe(true);
    expect(/[\uD800-\uDBFF]$/.test(cut)).toBe(false);
  });
});
