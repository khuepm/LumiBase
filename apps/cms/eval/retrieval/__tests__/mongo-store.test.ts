import { describe, expect, it } from 'vitest';
import type { RetrievalChunk } from '../../../src/services/retrieval-index';
import type { VectorCandidate, VectorCandidateQuery } from '../../../src/services/retrieval-vector-store';
import {
  chunkDocument,
  fuseRrf,
  indexDefinitions,
  queryTerms,
  rankRows,
  rankWithTies,
  type RankedRow,
  RRF_K,
  searchFilter,
  vectorFilter,
  vectorIndexName,
} from '../mongo-store';

const query = (over: Partial<VectorCandidateQuery> = {}): VectorCandidateQuery => ({
  siteId: 's1', collection: 'articles', fields: ['title', 'body'], statuses: ['published'],
  limit: 10, query: 'Refund policy, refund!', vector: null, mode: 'hybrid', ...over,
});

const chunk = (over: Partial<RetrievalChunk> = {}): RetrievalChunk => ({
  id: 'c1', item: 'i1', collection: 'articles', field: 'body', position: 2, revision: 7, status: 'published',
  dataClasses: ['internal'], text: 'hello', vectorVersion: 'hash-bow@3',
  _vectors: { e: { embeddings: [[0.1, Number.NaN, 0.3]], regenerate: false } }, ...over,
});

const cand = (item: string, score = 1): VectorCandidate => ({ item, field: 'body', position: 0, revision: 1, score });

describe('MongoVectorStore pure parts', () => {
  it('maps a chunk to a document mirroring the pg row', () => {
    const now = new Date(0);
    const doc = chunkDocument({ siteId: 's1', collection: 'articles', itemId: 'i1' }, chunk(), now);
    expect(doc).toEqual({
      _id: 's1:c1', siteId: 's1', collection: 'articles', itemId: 'i1', chunkId: 'c1', field: 'body', position: 2,
      revision: 7, status: 'published', dataClasses: ['internal'], text: 'hello', vectorVersion: 'hash-bow@3',
      dimensions: 3, embedding: [0.1, 0, 0.3], updatedAt: now,
    });
  });

  it('omits the embedding (and its version) for a chunk without a vector', () => {
    const doc = chunkDocument({ siteId: 's1', collection: 'articles', itemId: 'i1' },
      chunk({ _vectors: { e: { embeddings: [], regenerate: false } } }));
    expect(doc).not.toHaveProperty('embedding');
    expect(doc).toMatchObject({ vectorVersion: null, dimensions: null });
    expect(chunkDocument({ siteId: 's', collection: 'c', itemId: 'i' }, chunk({ _vectors: undefined }))).not.toHaveProperty('embedding');
  });

  it('pre-filters vector search on site, collection, fields, status and vector version', () => {
    expect(vectorFilter(query(), 'v@3')).toEqual({
      siteId: { $eq: 's1' }, collection: { $eq: 'articles' }, field: { $in: ['title', 'body'] },
      status: { $in: ['published'] }, vectorVersion: { $eq: 'v@3' },
    });
    expect(vectorFilter(query({ statuses: null }), 'v@3')).not.toHaveProperty('status');
  });

  it('pre-filters lexical search with the same scope', () => {
    expect(searchFilter(query())).toEqual([
      { equals: { path: 'siteId', value: 's1' } },
      { equals: { path: 'collection', value: 'articles' } },
      { in: { path: 'field', value: ['title', 'body'] } },
      { in: { path: 'status', value: ['published'] } },
    ]);
    expect(searchFilter(query({ statuses: null }))).toHaveLength(3);
  });

  it('extracts distinct lowercase terms like the pg store', () => {
    expect(queryTerms('Refund policy, refund! Đổi trả')).toEqual(['refund', 'policy', 'đổi', 'trả']);
    expect(queryTerms('  ?! ')).toEqual([]);
  });

  it('fuses lexical and vector lists by reciprocal rank with K = 60', () => {
    expect(RRF_K).toBe(60);
    const fused = fuseRrf([[cand('a'), cand('b')], [cand('b'), cand('c')]], 10);
    expect(fused.map((c) => c.item)).toEqual(['b', 'a', 'c']);
    expect(fused[0]!.score).toBeCloseTo(1 / 62 + 1 / 61);
    expect(fused[1]!.score).toBeCloseTo(1 / 61);
    expect(fuseRrf([[cand('a'), cand('b')], [cand('c')]], 1)).toHaveLength(1);
  });

  it('breaks score ties on the chunk id, not engine order', () => {
    const row = (id: string, score: number) => ({ _id: `s1:${id}`, itemId: id, field: 'body', position: 0, revision: 1, score });
    expect(rankRows([row('z', 0.5), row('b', 0.9), row('a', 0.5)], 2).map((r) => r.item)).toEqual(['b', 'a']);
  });

  it('fetches more while equal scores straddle the window edge', async () => {
    const row = (id: string, score: number): RankedRow => ({ _id: `s1:${id}`, itemId: id, field: 'body', position: 0, revision: 1, score });
    // Engine order among ties is arbitrary: here the lowest ids come last.
    const all = [row('top', 0.9), ...['z', 'y', 'x', 'w', 'v', 'u', 'b', 'a'].map((id) => row(id, 0))];
    const limits: number[] = [];
    const ranked = await rankWithTies(async (limit) => { limits.push(limit); return all.slice(0, limit); }, 3);
    expect(ranked.map((r) => r.item)).toEqual(['top', 'a', 'b']);
    expect(limits).toEqual([6, 24]);
    // No tie at the edge: one fetch.
    const distinct = [0.9, 0.8, 0.7, 0.6, 0.5, 0.4, 0.3].map((s, i) => row(`d${i}`, s));
    const one: number[] = [];
    await rankWithTies(async (limit) => { one.push(limit); return distinct.slice(0, limit); }, 3);
    expect(one).toEqual([6]);
  });

  it('defines a cosine vector index with filter paths and a corpus-independent text index', () => {
    const [vector, text] = indexDefinitions(1024);
    expect(vector).toMatchObject({ name: vectorIndexName(1024), type: 'vectorSearch' });
    expect(vector!.definition.fields).toEqual([
      { type: 'vector', path: 'embedding', numDimensions: 1024, similarity: 'cosine' },
      ...['siteId', 'collection', 'field', 'status', 'vectorVersion'].map((path) => ({ type: 'filter', path })),
    ]);
    expect(text).toMatchObject({ type: 'search' });
    expect(text!.definition.mappings.fields.text.similarity).toEqual({ type: 'stableTfl' });
  });
});
