import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { retrievalChunks, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { CompiledPermission } from '../permission-service';
import type { ChunkEmbedder, IndexableField } from '../retrieval-index';
import { defaultRetrievalGrants, type RetrievalPolicy } from '../retrieval-policy';
import { fieldReadable, RetrievalService } from '../retrieval-service';
import { PgVectorStore } from '../retrieval-vector-store';
import { tokens } from './helpers/memory-search';

/**
 * pgvector engine (ADR-016, R05 #1032) against REAL PostgreSQL with pgvector.
 * Skips itself on a server where migration 0076 found no `vector` extension.
 *
 * The embedder is a deterministic hashed bag of words — it says nothing about
 * retrieval quality, only that the store ranks, filters, versions and removes
 * correctly in every mode.
 */

const SITE = 'site_r05_a';
const OTHER = 'site_r05_b';

function hashedEmbedder(dimensions: number, model = 'hash-bow'): ChunkEmbedder & { embedQuery(q: string): number[] } {
  const embed = (text: string) => {
    const v = new Array<number>(dimensions).fill(0);
    for (const t of tokens(text)) {
      let h = 0;
      for (const ch of t) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
      v[h % dimensions]! += 1;
    }
    const norm = Math.hypot(...v) || 1;
    return v.map((x) => x / norm);
  };
  return {
    model, dimensions, destinationId: 'hash',
    embed: async (texts) => texts.map(embed),
    embedQuery: embed,
  };
}

const FIELDS: IndexableField[] = [
  { name: 'title', type: 'string', classification: 'none', encrypted: false, searchable: true },
  { name: 'body', type: 'text', classification: 'none', encrypted: false, searchable: true },
  { name: 'secret', type: 'text', classification: 'internal', encrypted: false, searchable: true },
];

const ROWS = [
  { id: 'r1', title: 'Solar panel cleaning', body: 'Rinse solar panels every quarter with soft water.' },
  { id: 'r2', title: 'Inverter fault codes', body: 'E21 means grid overvoltage on the inverter.' },
  { id: 'r3', title: 'Heat pump buying guide', body: 'Compare SCOP ratings and noise.', secret: 'solar solar solar' },
];

function policy(siteId: string): RetrievalPolicy {
  return {
    siteId, indexDestination: null, semanticRatio: 0.5,
    grants: [...defaultRetrievalGrants(siteId), { siteId, dataClass: 'none', action: 'transfer', destinationId: 'hash' }],
  };
}

describe.skipIf(!hasDbIntegrationUrl)('pgvector retrieval engine (R05) — DB integration', () => {
  let db: Database;
  let available = false;
  let store: PgVectorStore;

  beforeAll(async () => {
    db = await connectDbIntegration('retrieval-pgvector');
    const result = await db.execute(sql`SELECT to_regclass('lumibase_retrieval_chunks') AS t`);
    const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ t: unknown }>;
    available = rows[0]?.t != null;
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`).catch(() => undefined);
  });

  beforeEach(async (ctx) => {
    if (!available) ctx.skip();
    store = new PgVectorStore(db);
    await db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
    await db.insert(sites).values([
      { organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'R05 A' },
      { organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: OTHER, name: 'R05 B' },
    ]);
  });

  async function index(embedder: ChunkEmbedder | null) {
    for (const row of ROWS) {
      const { id, ...data } = row;
      await store.syncItem({ siteId: SITE, collection: 'articles', itemId: id, version: 1, status: 'published', data }, FIELDS, policy(SITE), embedder);
    }
    await store.syncItem({ siteId: OTHER, collection: 'articles', itemId: 'b1', version: 1, status: 'published', data: { title: 'Solar panel cleaning site B' } },
      FIELDS, policy(OTHER), embedder);
  }

  function query(embedder: ReturnType<typeof hashedEmbedder>, q: string, mode: 'exact' | 'hnsw' | 'hybrid' | 'lexical', fields = ['title', 'body']) {
    return store.candidates({
      siteId: SITE, collection: 'articles', fields, statuses: null, limit: 5, query: q, mode,
      vector: mode === 'lexical' ? null : { values: embedder.embedQuery(q), version: `${embedder.model}@${embedder.dimensions}`, dimensions: embedder.dimensions },
    });
  }

  it('ranks the same item first in exact, HNSW, hybrid and lexical modes, within the site and the readable fields', async () => {
    const embedder = hashedEmbedder(1024);
    await index(embedder);
    for (const mode of ['exact', 'hnsw', 'hybrid', 'lexical'] as const) {
      const hits = await query(embedder, 'inverter fault codes', mode);
      expect(hits[0]?.item, mode).toBe('r2');
      expect(hits.every((h) => h.field !== 'secret'), mode).toBe(true);
    }
    const solar = await query(embedder, 'solar panel cleaning', 'hybrid');
    expect(solar.map((h) => h.item)).not.toContain('b1');
    // Only the unreadable `secret` field of r3 mentions solar: lexically it is no candidate.
    expect((await query(embedder, 'solar', 'lexical')).map((h) => h.item)).toEqual(['r1', 'r1']);
  });

  it('HNSW agrees with the exact scan on this corpus (ANN recall vs exact)', async () => {
    const embedder = hashedEmbedder(1024);
    await index(embedder);
    for (const q of ['solar panels', 'heat pump noise', 'grid overvoltage']) {
      const exact = (await query(embedder, q, 'exact')).map((h) => h.item);
      const ann = (await query(embedder, q, 'hnsw')).map((h) => h.item);
      expect(ann[0]).toBe(exact[0]);
      expect(new Set(ann)).toEqual(new Set(exact));
    }
  });

  it('never compares vectors across versions, and keeps sizes outside the HNSW index searchable exactly', async () => {
    const small = hashedEmbedder(8, 'hash-small');
    await index(small);
    const big = hashedEmbedder(1024);
    expect(await query(big, 'inverter', 'exact')).toEqual([]); // stored vectors are hash-small@8
    expect((await query(small, 'inverter fault', 'exact'))[0]?.item).toBe('r2');
  });

  it('upserts idempotently, removes obsolete chunks and deleted items, and is site-scoped', async () => {
    const embedder = hashedEmbedder(1024);
    await index(embedder);
    await index(embedder);
    const count = async (siteId: string) => (await db.select({ id: retrievalChunks.id }).from(retrievalChunks)
      .where(eq(retrievalChunks.siteId, siteId))).length;
    expect(await count(SITE)).toBe(7); // title + body for three items, and r3's `secret` (internal: indexed, never a candidate here)
    await store.syncItem({ siteId: SITE, collection: 'articles', itemId: 'r1', version: 2, status: 'published', data: { title: 'Solar panel cleaning' } },
      FIELDS, policy(SITE), embedder);
    const r1 = await db.select({ field: retrievalChunks.field, revision: retrievalChunks.revision }).from(retrievalChunks)
      .where(and(eq(retrievalChunks.siteId, SITE), eq(retrievalChunks.itemId, 'r1')));
    expect(r1).toEqual([{ field: 'title', revision: 2 }]);
    expect(await store.removeItem(SITE, 'articles', 'r2')).toBe(2);
    expect(await count(OTHER)).toBe(1);
  });

  it('rls-policies.sql puts the table under site isolation when it exists', async () => {
    const { readFileSync } = await import('node:fs');
    const { resolve } = await import('node:path');
    const file = readFileSync(resolve(__dirname, '../../../../../packages/database/migrations/rls-policies.sql'), 'utf8');
    await db.execute(sql.raw(file));
    const result = await db.execute(sql`SELECT policyname FROM pg_policies WHERE tablename = 'lumibase_retrieval_chunks' ORDER BY policyname`);
    const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ policyname: string }>;
    expect(rows.map((r) => r.policyname)).toEqual(['site_isolation', 'site_isolation_permit']);
  });

  it('RetrievalService on the pgvector engine re-authorizes every hit', async () => {
    const embedder = hashedEmbedder(1024);
    await index(embedder);
    const permission = { collection: 'articles', action: 'read', rule: null, fields: ['title', 'body'], presets: {}, validation: {}, sources: [] } as unknown as CompiledPermission;
    const service = new RetrievalService({
      db, siteId: SITE, vectorStore: store, policy: policy(SITE),
      permissions: { canAccess: async () => permission },
      // r2 was deleted after indexing; r1 was edited (version 2).
      items: {
        list: async (_c, params) => ({
          data: ROWS.filter((r) => (params.filter as { id: { _in: string[] } }).id._in.includes(r.id) && r.id !== 'r2')
            .map(({ id, ...data }) => ({ id, version: id === 'r1' ? 2 : 1, data: Object.fromEntries(Object.entries(data).filter(([k]) => fieldReadable(permission, k))) })),
        }),
      },
      loadFields: async () => ({ collectionId: 'c', fields: FIELDS }),
    });
    const result = await service.retrieve({ collection: 'articles', query: 'solar inverter heat pump', k: 3 });
    expect(result.items.map((i) => i.id)).toEqual(['r3']);
    // A field-restricted caller gets no counts of what was dropped.
    expect(result.meta.diagnostics).toBeUndefined();
  });
});
