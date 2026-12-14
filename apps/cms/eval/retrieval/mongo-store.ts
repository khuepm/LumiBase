/**
 * MongoDB Atlas Vector Search store for experiment E7 (ADR-016, R06) —
 * eval-only. It lives under `eval/` so the Worker bundle never imports the
 * driver, and it is not a production engine: E7 produces comparable evidence
 * against the pgvector store (E3–E6), nothing more.
 *
 * Same contract as `PgVectorStore` (`syncItem`, `candidates`) and the same
 * lifecycle: chunks are built by `buildItemChunks` and embedded by
 * `embedChunks` unchanged — the vectors are identical across engines — then
 * written as one document per chunk, obsolete chunks of the item deleted.
 *
 * Two Atlas indexes on the chunk collection, created by `ensureIndexes`:
 *  - a `vectorSearch` index (cosine) on `embedding`, with filter paths for
 *    site, collection, field, status and vector version;
 *  - a `search` index on `text` for the lexical list. Its similarity is
 *    `stableTfl` (term frequency and length only, no corpus statistics): BM25's
 *    IDF is computed over the whole index, so other sites' and hidden rows'
 *    text would move this site's scores — a side channel the paired-corpus
 *    control (R01) reports as a leak. pgvector's `ts_rank` has none either.
 *
 * Modes match `PgVectorStore`: `exact` ($vectorSearch exact, E3 analogue),
 * `hnsw` (ANN $vectorSearch, E4 → E7v), `lexical` ($search) and `hybrid`
 * (reciprocal-rank fusion with K = 60, done in code for parity rather than
 * `$rankFusion`, E5 → E7). Every query pre-filters on site + collection +
 * field (+ status when the row rule gives one). Ties are broken on the chunk
 * id over the whole tie group, as the pg store's ORDER BY does, so hidden rows
 * cannot decide which of several equal scores enter the window
 * (`rankWithTies`).
 */

import type { Collection, Document, MongoClient } from 'mongodb';
import {
  buildItemChunks,
  embedChunks,
  type ChunkEmbedder,
  type ChunkSyncResult,
  type IndexableField,
  type ItemSnapshot,
  type RetrievalChunk,
} from '../../src/services/retrieval-index';
import type { RetrievalPolicy } from '../../src/services/retrieval-policy';
import type { VectorCandidate, VectorCandidateQuery } from '../../src/services/retrieval-vector-store';

/** Reciprocal-rank fusion constant — the same as `PgVectorStore`. */
export const RRF_K = 60;
export const SEARCH_INDEX = 'retrieval_text';
export const vectorIndexName = (dimensions: number) => `retrieval_vector_${dimensions}`;
/** First fetch is this multiple of the window; it grows while equal scores straddle the window's edge. */
const TIE_SLACK = 2;
const MAX_CANDIDATES = 10_000;

export interface ChunkDocument {
  /** `siteId:chunkId` — the pg key is (site_id, id). */
  _id: string;
  siteId: string;
  collection: string;
  itemId: string;
  chunkId: string;
  field: string;
  position: number;
  revision: number;
  status: string;
  dataClasses: string[];
  text: string;
  vectorVersion: string | null;
  dimensions: number | null;
  /** Absent (not null) without a vector: the vector index skips the document. */
  embedding?: number[];
  updatedAt: Date;
}

/** Pure: the stored document for one chunk, mirroring the pg chunk row. */
export function chunkDocument(item: Pick<ItemSnapshot, 'siteId' | 'collection' | 'itemId'>, chunk: RetrievalChunk, now = new Date()): ChunkDocument {
  const slot = chunk._vectors ? Object.values(chunk._vectors)[0] : undefined;
  const vector = slot?.embeddings[0] ?? null;
  return {
    _id: `${item.siteId}:${chunk.id}`,
    siteId: item.siteId,
    collection: item.collection,
    itemId: item.itemId,
    chunkId: chunk.id,
    field: chunk.field,
    position: chunk.position,
    revision: chunk.revision,
    status: chunk.status,
    dataClasses: [...chunk.dataClasses],
    text: chunk.text,
    vectorVersion: vector ? chunk.vectorVersion : null,
    dimensions: vector ? vector.length : null,
    ...(vector ? { embedding: vector.map((v) => (Number.isFinite(v) ? v : 0)) } : {}),
    updatedAt: now,
  };
}

/** Pure: the `$vectorSearch` pre-filter (MQL subset on filter paths). */
export function vectorFilter(q: VectorCandidateQuery, vectorVersion: string): Document {
  return {
    siteId: { $eq: q.siteId },
    collection: { $eq: q.collection },
    field: { $in: q.fields },
    ...(q.statuses ? { status: { $in: q.statuses } } : {}),
    vectorVersion: { $eq: vectorVersion },
  };
}

/** Pure: the `$search` filter clauses (`token` fields). */
export function searchFilter(q: VectorCandidateQuery): Document[] {
  return [
    { equals: { path: 'siteId', value: q.siteId } },
    { equals: { path: 'collection', value: q.collection } },
    { in: { path: 'field', value: q.fields } },
    ...(q.statuses ? [{ in: { path: 'status', value: q.statuses } }] : []),
  ];
}

/** Pure: the query terms, as the pg store extracts them (any term may match). */
export function queryTerms(query: string): string[] {
  return [...new Set(query.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
}

/** Pure: reciprocal-rank fusion of ranked lists, as in `PgVectorStore.candidates`. */
export function fuseRrf(lists: VectorCandidate[][], limit: number): VectorCandidate[] {
  const fused = new Map<string, VectorCandidate>();
  for (const list of lists) {
    list.forEach((c, rank) => {
      const key = `${c.item}\u0000${c.field}\u0000${c.position}`;
      const prev = fused.get(key);
      const add = 1 / (RRF_K + rank + 1);
      fused.set(key, prev ? { ...prev, score: prev.score + add } : { ...c, score: add });
    });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}

/** Pure: index definitions for the given embedding dimensions. */
export function indexDefinitions(dimensions: number): Array<{ name: string; type: 'search' | 'vectorSearch'; definition: Document }> {
  return [
    {
      name: vectorIndexName(dimensions),
      type: 'vectorSearch',
      definition: {
        fields: [
          { type: 'vector', path: 'embedding', numDimensions: dimensions, similarity: 'cosine' },
          ...['siteId', 'collection', 'field', 'status', 'vectorVersion'].map((path) => ({ type: 'filter', path })),
        ],
      },
    },
    {
      name: SEARCH_INDEX,
      type: 'search',
      definition: {
        mappings: {
          dynamic: false,
          fields: {
            text: { type: 'string', analyzer: 'lucene.standard', similarity: { type: 'stableTfl' } },
            siteId: { type: 'token' },
            collection: { type: 'token' },
            field: { type: 'token' },
            status: { type: 'token' },
          },
        },
      },
    },
  ];
}

export interface RankedRow {
  _id: string;
  itemId: string;
  field: string;
  position: number;
  revision: number;
  score: number;
}

/** Pure: order by score, ties by chunk id (the `_id` order within one site), then cut to the window. */
export function rankRows(rows: RankedRow[], limit: number): VectorCandidate[] {
  return [...rows]
    .sort((a, b) => b.score - a.score || (a._id < b._id ? -1 : a._id > b._id ? 1 : 0))
    .slice(0, limit)
    .map((r) => ({ item: r.itemId, field: r.field, position: r.position, revision: r.revision, score: r.score }));
}

/**
 * Pure (given `fetch`): the window ordered as the pg store orders it — score,
 * then chunk id over ALL rows. An engine cut at `limit` picks among equal
 * scores in its own order, which hidden rows change (the paired-corpus control
 * sees that as a leak), so while the last fetched score still equals the score
 * at the window's edge, fetch more until the tie group is complete.
 */
export async function rankWithTies(
  fetch: (limit: number) => Promise<RankedRow[]>,
  want: number,
  max = MAX_CANDIDATES,
): Promise<VectorCandidate[]> {
  let limit = Math.min(Math.max(want * TIE_SLACK, 1), max);
  for (;;) {
    const rows = await fetch(limit);
    if (rows.length < limit || limit >= max || rows.length < want) return rankRows(rows, want);
    const scores = rows.map((r) => r.score).sort((a, b) => b - a);
    if (scores[scores.length - 1]! < scores[want - 1]!) return rankRows(rows, want);
    limit = Math.min(limit * 4, max);
  }
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export class MongoVectorStore {
  private readonly chunks: Collection<ChunkDocument>;

  constructor(client: MongoClient, dbName: string, collectionName = 'retrieval_chunks') {
    this.chunks = client.db(dbName).collection<ChunkDocument>(collectionName);
  }

  /** Create the collection and both Atlas indexes, then wait until they are queryable. */
  async ensureIndexes(dimensions: number, timeoutMs = 300_000): Promise<void> {
    const db = this.chunks.db;
    const exists = await db.listCollections({ name: this.chunks.collectionName }, { nameOnly: true }).hasNext();
    if (!exists) await db.createCollection(this.chunks.collectionName);
    const wanted = indexDefinitions(dimensions);
    const present = new Set((await this.chunks.listSearchIndexes().toArray()).map((i) => String(i.name)));
    const missing = wanted.filter((w) => !present.has(w.name));
    if (missing.length) await this.chunks.createSearchIndexes(missing);
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const indexes = (await this.chunks.listSearchIndexes().toArray()) as Array<{ name: string; queryable?: boolean; status?: string }>;
      const ready = wanted.every((w) => indexes.some((i) => i.name === w.name && i.queryable === true));
      if (ready) return;
      const failed = indexes.find((i) => wanted.some((w) => w.name === i.name) && i.status === 'FAILED');
      if (failed) throw new Error(`Atlas search index ${String(failed.name)} failed to build`);
      if (Date.now() > deadline) throw new Error('Atlas search indexes did not become queryable in time');
      await wait(1000);
    }
  }

  /** Write the item's chunks for its current state and delete the rest. */
  async syncItem(
    item: ItemSnapshot,
    itemFields: readonly IndexableField[],
    policy: RetrievalPolicy,
    embedder?: ChunkEmbedder | null,
  ): Promise<ChunkSyncResult> {
    const chunks = await buildItemChunks(item, itemFields, policy);
    if (embedder) await embedChunks(chunks, policy, embedder);
    return this.writeItem(item, chunks);
  }

  /** Write already built (and embedded) chunks of an item and delete the rest. */
  async writeItem(item: ItemSnapshot, chunks: readonly RetrievalChunk[]): Promise<ChunkSyncResult> {
    const now = new Date();
    const docs = chunks.map((chunk) => chunkDocument(item, chunk, now));
    const removed = await this.chunks.deleteMany({
      siteId: item.siteId, collection: item.collection, itemId: item.itemId,
      ...(docs.length ? { _id: { $nin: docs.map((d) => d._id) } } : {}),
    });
    if (docs.length) {
      // A document that carries this id under another item is taken over whole.
      await this.chunks.bulkWrite(docs.map((doc) => ({ replaceOne: { filter: { _id: doc._id }, replacement: doc, upsert: true } })));
    }
    return { indexed: docs.length, removed: removed.deletedCount, embedded: docs.filter((d) => d.embedding).length };
  }

  async removeItem(siteId: string, collection: string, itemId: string): Promise<number> {
    return (await this.chunks.deleteMany({ siteId, collection, itemId })).deletedCount;
  }

  /**
   * mongot replicates writes asynchronously: wait until both indexes see every
   * chunk of the given sites before the eval queries them.
   */
  async waitUntilSearchable(siteIds: string[], dimensions: number | null, timeoutMs = 120_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    const total = await this.chunks.countDocuments({ siteId: { $in: siteIds } });
    const withVector = await this.chunks.countDocuments({ siteId: { $in: siteIds }, embedding: { $exists: true } });
    for (;;) {
      const [meta] = await this.chunks.aggregate<{ count?: { total?: number } }>([
        { $searchMeta: { index: SEARCH_INDEX, in: { path: 'siteId', value: siteIds }, count: { type: 'total' } } },
      ]).toArray();
      let lexicalOk = (meta?.count?.total ?? 0) === total;
      let vectorOk = true;
      if (dimensions && withVector > 0) {
        const seen = await this.chunks.aggregate([
          {
            $vectorSearch: {
              index: vectorIndexName(dimensions), path: 'embedding', queryVector: new Array<number>(dimensions).fill(1 / Math.sqrt(dimensions)),
              exact: true, limit: Math.min(withVector + 1, MAX_CANDIDATES), filter: { siteId: { $in: siteIds } },
            },
          },
          { $count: 'n' },
        ]).toArray();
        vectorOk = Number(seen[0]?.n ?? 0) === withVector;
      }
      if (total === 0) lexicalOk = true;
      if (lexicalOk && vectorOk) return;
      if (Date.now() > deadline) throw new Error('Atlas search indexes did not catch up with the eval writes');
      await wait(250);
    }
  }

  /** Delete the given sites' chunks; drop the collection (and its indexes) once it is empty. */
  async dropSites(siteIds: string[]): Promise<void> {
    await this.chunks.deleteMany({ siteId: { $in: siteIds } });
    if ((await this.chunks.estimatedDocumentCount()) === 0) await this.chunks.drop().catch(() => undefined);
  }

  /** Ranked chunk candidates, already restricted to the given site, collection and fields. */
  async candidates(q: VectorCandidateQuery): Promise<VectorCandidate[]> {
    if (q.fields.length === 0 || q.statuses?.length === 0) return [];
    const lexical = q.mode === 'lexical' || q.mode === 'hybrid' ? await this.lexical(q) : [];
    if (q.mode === 'lexical' || !q.vector) return lexical;
    const semantic = await this.semantic(q, q.mode === 'exact');
    if (q.mode !== 'hybrid') return semantic;
    return fuseRrf([lexical, semantic], q.limit);
  }

  private async lexical(q: VectorCandidateQuery): Promise<VectorCandidate[]> {
    const terms = queryTerms(q.query);
    if (terms.length === 0) return [];
    return rankWithTies((limit) => this.chunks.aggregate<RankedRow>([
      {
        $search: {
          index: SEARCH_INDEX,
          compound: { must: [{ text: { path: 'text', query: terms } }], filter: searchFilter(q) },
        },
      },
      { $limit: limit },
      { $project: { _id: 1, itemId: 1, field: 1, position: 1, revision: 1, score: { $meta: 'searchScore' } } },
    ]).toArray(), q.limit);
  }

  private async semantic(q: VectorCandidateQuery, exact: boolean): Promise<VectorCandidate[]> {
    const vector = q.vector!;
    return rankWithTies((limit) => this.chunks.aggregate<RankedRow>([
      {
        $vectorSearch: {
          index: vectorIndexName(vector.dimensions),
          path: 'embedding',
          queryVector: vector.values.map((v) => (Number.isFinite(v) ? v : 0)),
          limit,
          ...(exact ? { exact: true } : { numCandidates: Math.min(Math.max(limit * 20, 200), MAX_CANDIDATES) }),
          filter: vectorFilter(q, vector.version),
        },
      },
      // Atlas reports cosine as (1 + cos) / 2; return cos, as `1 - distance` does in pg.
      { $project: { _id: 1, itemId: 1, field: 1, position: 1, revision: 1, score: { $subtract: [{ $multiply: [2, { $meta: 'vectorSearchScore' }] }, 1] } } },
    ]).toArray(), q.limit);
  }
}
