import { describe, expect, it } from 'vitest';
import type { Database } from '@lumibase/database';
import type { CompiledPermission } from '../permission-service';
import {
  buildItemChunks,
  chunkText,
  removeItemChunks,
  retrievalIndexName,
  syncItemChunks,
  type ChunkEmbedder,
  type IndexableField,
  type ItemSnapshot,
} from '../retrieval-index';
import {
  defaultRetrievalGrants,
  fieldDataClasses,
  mayIndex,
  mayTransfer,
  parseRetrievalSettings,
  type RetrievalPolicy,
} from '../retrieval-policy';
import { fieldReadable, RetrievalService, type RetrievalItemReader } from '../retrieval-service';
import { MemorySearch } from './helpers/memory-search';

const SITE = 'site_a';
const COLLECTION = 'articles';

const FIELDS: IndexableField[] = [
  { name: 'title', type: 'string', classification: 'none', encrypted: false, searchable: true },
  { name: 'body', type: 'text', classification: 'internal', encrypted: false, searchable: true },
  { name: 'secret', type: 'text', classification: 'internal', encrypted: false, searchable: true },
  { name: 'email', type: 'string', classification: 'pii', encrypted: true, searchable: true },
  { name: 'rank', type: 'integer', classification: 'none', encrypted: false, searchable: true },
];

function defaultPolicy(overrides: Partial<RetrievalPolicy> = {}): RetrievalPolicy {
  return { siteId: SITE, grants: defaultRetrievalGrants(SITE), indexDestination: null, semanticRatio: 0.5, ...overrides };
}

interface Row {
  id: string;
  version: number;
  status: string;
  data: Record<string, unknown>;
}

function permission(fields: string[] = ['*'], rule: Record<string, unknown> | null = null): CompiledPermission {
  return { collection: COLLECTION, action: 'read', rule, fields, presets: {}, validation: {}, sources: [] } as CompiledPermission;
}

/** ItemService stand-in: id filter, `status` row rule, field mask — the same order as the real one. */
function reader(rows: Row[], perm: CompiledPermission): RetrievalItemReader {
  return {
    async list(_collection, params) {
      const ids = ((params.filter as { id: { _in: string[] } }).id._in);
      const statusRule = (perm.rule as { status?: { _eq: string } } | null)?.status?._eq;
      return {
        data: rows
          .filter((r) => ids.includes(r.id) && (!statusRule || r.status === statusRule))
          .map((r) => ({
            ...r,
            data: Object.fromEntries(Object.entries(r.data).filter(([k]) => fieldReadable(perm, k))),
          })),
      };
    },
  };
}

async function indexAll(search: MemorySearch, rows: Row[], policy = defaultPolicy(), embedder?: ChunkEmbedder) {
  for (const row of rows) {
    await syncItemChunks(search, { siteId: SITE, collection: COLLECTION, itemId: row.id, version: row.version, status: row.status, data: row.data },
      FIELDS, policy, embedder);
  }
}

function service(search: MemorySearch, rows: Row[], perm: CompiledPermission, policy = defaultPolicy()) {
  return new RetrievalService({
    db: {} as Database,
    siteId: SITE,
    search,
    items: reader(rows, perm),
    permissions: { canAccess: async () => perm },
    policy,
    loadFields: async () => ({ collectionId: 'col_1', fields: FIELDS }),
  });
}

const BASE: Row[] = [
  { id: 'a1', version: 1, status: 'published', data: { title: 'Solar panel cleaning', body: 'Rinse solar panels every quarter.' } },
  { id: 'a2', version: 1, status: 'published', data: { title: 'Inverter fault codes', body: 'E21 means grid overvoltage.' } },
  { id: 'a3', version: 1, status: 'published', data: { title: 'Heat pump buying guide', body: 'Compare SCOP for solar homes.' } },
];

describe('retrieval policy (B179)', () => {
  it('indexes none/internal by default and transfers nothing', () => {
    const policy = defaultPolicy();
    expect(mayIndex(policy, ['none'])).toBe(true);
    expect(mayIndex(policy, ['internal'])).toBe(true);
    expect(mayIndex(policy, ['pii', 'encrypted'])).toBe(false);
    expect(mayTransfer(policy, ['none'], 'voyage')).toBe(false);
  });

  it('a stored policy replaces the default, binds to the site and fails closed when malformed', () => {
    const policy = parseRetrievalSettings(SITE, {
      grants: [{ action: 'transfer', dataClass: 'internal', destinationId: 'voyage', siteId: 'site_other' }],
    }, null);
    expect(policy.grants).toEqual([{ action: 'transfer', dataClass: 'internal', destinationId: 'voyage', siteId: SITE }]);
    expect(mayIndex(policy, ['internal'])).toBe(false);
    expect(mayTransfer(policy, ['internal'], 'voyage')).toBe(true);
    expect(parseRetrievalSettings(SITE, { grants: 'all' }, null).grants).toEqual([]);
  });

  it('an externally hosted index needs a transfer grant as well', () => {
    const external = defaultPolicy({ indexDestination: 'meili-cloud' });
    expect(mayIndex(external, ['none'])).toBe(false);
    expect(mayIndex({ ...external, grants: [...external.grants, { siteId: SITE, dataClass: 'none', action: 'transfer', destinationId: 'meili-cloud' }] }, ['none'])).toBe(true);
  });

  it('maps encryption and unknown classifications to their own classes', () => {
    expect(fieldDataClasses({ classification: 'pii', encrypted: true })).toEqual(['pii', 'encrypted']);
    expect(fieldDataClasses({ classification: 'secret-ish', encrypted: false })).toEqual(['unclassified']);
  });
});

describe('chunk index lifecycle (R03, B181)', () => {
  it('chunks one field per chunk, skips encrypted, ungranted and non-text fields', async () => {
    const item: ItemSnapshot = {
      siteId: SITE, collection: COLLECTION, itemId: 'x', version: 3, status: 'published',
      data: { title: 'T', body: 'B', email: 'ciphertext', rank: 7 },
    };
    const chunks = await buildItemChunks(item, FIELDS, defaultPolicy());
    expect(chunks.map((c) => [c.field, c.revision, c.dataClasses])).toEqual([
      ['title', 3, ['none']],
      ['body', 3, ['internal']],
    ]);
  });

  it('splits long text on boundaries without losing text', () => {
    const text = Array.from({ length: 40 }, (_, i) => `Sentence number ${i} about solar.`).join(' ');
    const parts = chunkText(text, 200);
    expect(parts.every((p) => p.length <= 200)).toBe(true);
    expect(parts.join(' ').replace(/\s+/g, ' ')).toBe(text);
  });

  it('upserts idempotently and removes chunks the current state no longer produces', async () => {
    const search = new MemorySearch();
    const index = retrievalIndexName(SITE, COLLECTION);
    const long = { siteId: SITE, collection: COLLECTION, itemId: 'x', version: 1, status: 'published', data: { title: 'T', body: 'word '.repeat(600) } };
    await syncItemChunks(search, long, FIELDS, defaultPolicy());
    await syncItemChunks(search, long, FIELDS, defaultPolicy()); // retried job
    const first = search.indexes.get(index)!.size;
    expect(first).toBeGreaterThan(2);
    await syncItemChunks(search, { ...long, version: 2, data: { title: 'T' } }, FIELDS, defaultPolicy());
    expect([...search.indexes.get(index)!.values()].map((d) => [d.field, d.revision])).toEqual([['title', 2]]);
    expect(await removeItemChunks(search, SITE, COLLECTION, 'x')).toBe(1);
    expect(search.indexes.get(index)!.size).toBe(0);
  });

  it('a failed write propagates so the queue retries it', async () => {
    const search = new MemorySearch();
    search.failNextIndex = true;
    await expect(syncItemChunks(search, { siteId: SITE, collection: COLLECTION, itemId: 'x', version: 1, status: 'published', data: { title: 'T' } },
      FIELDS, defaultPolicy())).rejects.toThrow('engine unavailable');
  });

  it('embeds only chunks whose classes may go to the embedder, and versions vectors by model and size', async () => {
    const search = new MemorySearch();
    const sent: string[] = [];
    const embedder: ChunkEmbedder = {
      model: 'voyage-4-lite', dimensions: 4, destinationId: 'voyage',
      embed: async (texts) => { sent.push(...texts); return texts.map(() => [1, 0, 0, 0]); },
    };
    const policy = defaultPolicy({ grants: [...defaultRetrievalGrants(SITE), { siteId: SITE, dataClass: 'none', action: 'transfer', destinationId: 'voyage' }] });
    await indexAll(search, [BASE[0]!], policy, embedder);
    expect(sent).toEqual(['Solar panel cleaning']); // the internal body never left
    const docs = [...search.indexes.get(retrievalIndexName(SITE, COLLECTION))!.values()];
    const title = docs.find((d) => d.field === 'title')!;
    const body = docs.find((d) => d.field === 'body')!;
    expect(title.vectorVersion).toBe('voyage-4-lite@4');
    expect(title._vectors).toEqual({ lb_voyage_4_lite_4: { embeddings: [[1, 0, 0, 0]], regenerate: false } });
    expect(body._vectors).toEqual({ lb_voyage_4_lite_4: { embeddings: [], regenerate: false } });
    expect(search.settings.get(retrievalIndexName(SITE, COLLECTION))?.embedders).toEqual({
      lb_voyage_4_lite_4: { source: 'userProvided', dimensions: 4 },
    });
  });
});

describe('RetrievalService (R03)', () => {
  it('ranks by the query, not by recency, and returns text from the authorized row', async () => {
    const search = new MemorySearch();
    await indexAll(search, BASE);
    const result = await service(search, BASE, permission()).retrieve({ collection: COLLECTION, query: 'inverter fault', k: 2 });
    expect(result.items[0]).toMatchObject({ id: 'a2', field: 'title', snippet: 'Inverter fault codes' });
    expect(result.items[0]!.score).toBeTypeOf('number');
    expect(result.meta).toMatchObject({ mode: 'lexical', reranked: false });
    expect(result.meta.diagnostics).toBeDefined();
  });

  it('drops candidates that are deleted, revoked or newer than their chunk (index lag)', async () => {
    const search = new MemorySearch();
    await indexAll(search, BASE);
    const live: Row[] = [
      // a1 deleted (absent); a2 edited after indexing; a3 unchanged.
      { ...BASE[1]!, version: 2, data: { title: 'Inverter fault codes v2', body: 'changed' } },
      BASE[2]!,
    ];
    const result = await service(search, live, permission()).retrieve({ collection: COLLECTION, query: 'solar inverter', k: 3 });
    expect(result.items.map((i) => i.id)).toEqual(['a3']);
    expect(result.meta.diagnostics).toMatchObject({ dropped: 2 });
  });

  it('a field reclassified out of the index grant stops answering before reindexing', async () => {
    const search = new MemorySearch();
    await indexAll(search, BASE);
    const noInternal = defaultPolicy({ grants: [{ siteId: SITE, dataClass: 'none', action: 'index' }] });
    const result = await service(search, BASE, permission(), noInternal)
      .retrieve({ collection: COLLECTION, query: 'overvoltage', k: 3 });
    expect(result.items).toEqual([]); // 'overvoltage' is only in the internal body
  });

  it('does not send the query or candidates to a provider without a transfer grant', async () => {
    const search = new MemorySearch();
    await indexAll(search, BASE);
    const result = await new RetrievalService({
      db: {} as Database, siteId: SITE, search, items: reader(BASE, permission()),
      permissions: { canAccess: async () => permission() }, policy: defaultPolicy(),
      loadFields: async () => ({ collectionId: 'c', fields: FIELDS }),
      ai: {
        env: { EMBEDDING_PROVIDER: 'voyage', VOYAGE_API_KEY: 'k', RERANK_PROVIDER: 'voyage' },
        ctx: { runtime: {} as never, requestId: null },
        tenant: async () => ({ siteId: SITE, organizationId: null }),
      },
    }).retrieve({ collection: COLLECTION, query: 'solar', k: 2, mode: 'hybrid', rerank: true });
    expect(result.meta).toMatchObject({ mode: 'lexical', reranked: false, degraded: ['query-transfer-denied', 'rerank-transfer-denied'] });
  });
});

describe('observable signals for corpora that differ only in hidden data (R01 threat model, R03)', () => {
  const restricted = permission(['title', 'body'], { status: { _eq: 'published' } });

  async function run(rows: Row[], k = 3) {
    const search = new MemorySearch();
    await indexAll(search, rows);
    return service(search, rows, restricted).retrieve({ collection: COLLECTION, query: 'solar panels', k });
  }

  it('hidden fields change nothing: they are never candidates', async () => {
    const withSecrets = BASE.map((r) => ({ ...r, data: { ...r.data, secret: 'solar panels solar panels' } }));
    const plain = await run(BASE);
    const hidden = await run(withSecrets);
    expect(hidden).toEqual(plain);
  });

  it('hidden rows below the candidate window change nothing a restricted caller sees', async () => {
    const drafts: Row[] = Array.from({ length: 5 }, (_, i) => ({
      id: `d${i}`, version: 1, status: 'draft', data: { title: 'Solar panels draft', body: 'solar panels solar panels' },
    }));
    const plain = await run(BASE);
    const hidden = await run([...BASE, ...drafts]);
    expect(hidden).toEqual(plain);
    expect(hidden.items.every((i) => i.score === undefined)).toBe(true);
    expect(hidden.meta.diagnostics).toBeUndefined();
  });

  it('a status row rule is a pre-filter: hidden drafts that fill the window change nothing', async () => {
    const drafts: Row[] = Array.from({ length: 20 }, (_, i) => ({
      id: `d${String(i).padStart(2, '0')}`, version: 1, status: 'draft',
      data: { title: 'solar panels', body: 'solar panels' },
    }));
    expect(await run([...BASE, ...drafts])).toEqual(await run(BASE));
  });

  it('documents the residual: a rule the index cannot express, with hidden rows filling the window, shortens the result', async () => {
    // A row rule that is not an index pre-filter leaves this short-result
    // signal (R01). It is the residual risk the owner is asked to accept; the
    // over-fetch factor (5×k) sets how many hidden matches it takes.
    const drafts: Row[] = Array.from({ length: 20 }, (_, i) => ({
      id: `d${String(i).padStart(2, '0')}`, version: 1, status: 'draft',
      data: { title: 'solar panels', body: 'solar panels' },
    }));
    // Two conditions: not expressible as an engine filter, so enforced at hydration only.
    const unexpressible = permission(['title', 'body'], { status: { _eq: 'published' }, sort: { _gte: 0 } });
    const runWith = async (rows: Row[]) => {
      const search = new MemorySearch();
      await indexAll(search, rows);
      return service(search, rows, unexpressible).retrieve({ collection: COLLECTION, query: 'solar panels', k: 3 });
    };
    const plain = await runWith(BASE);
    const hidden = await runWith([...BASE, ...drafts]);
    expect(plain.items.length).toBeGreaterThan(hidden.items.length);
    // Even then, no count, score or window metadata reaches the caller.
    expect(Object.keys(hidden.meta).sort()).toEqual(['mode', 'reranked']);
  });
});
