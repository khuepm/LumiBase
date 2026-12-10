/**
 * pgvector retrieval engine (ADR-016, R05 #1032) — option C, built so the
 * matrix can run E3–E6 when Gate A fails. Off unless the deployment selects it
 * with `LUMIBASE_RETRIEVAL_ENGINE=pgvector` and migration 0075 created the
 * table (pgvector available).
 *
 * Same lifecycle as the Meilisearch chunk index (`retrieval-index.ts`): chunks
 * are built from the current row, versioned by `items.version`, obsolete ones
 * deleted, and every hit is re-authorized by `RetrievalService`. Only the
 * store differs. Every statement filters on `site_id` (and runs under RLS).
 *
 * Search modes:
 *  - `exact`  — sequential scan, exact cosine distance (E3; the ANN baseline);
 *  - `hnsw`   — the HNSW expression index for 1024-dimension vectors, with
 *               pgvector's iterative scan so a selective field filter still
 *               fills the window (E4);
 *  - `hybrid` — reciprocal-rank fusion of the lexical (tsvector) and vector
 *               candidate lists (E5; E6 adds the reranker in RetrievalService).
 */

import { retrievalChunks, type Database } from '@lumibase/database';
import { and, eq, inArray, notInArray, sql } from 'drizzle-orm';
import {
  buildItemChunks,
  embedChunks,
  type ChunkEmbedder,
  type ChunkSyncResult,
  type IndexableField,
  type ItemSnapshot,
  type RetrievalChunk,
} from './retrieval-index';
import type { RetrievalPolicy } from './retrieval-policy';

export type VectorSearchMode = 'exact' | 'hnsw' | 'hybrid' | 'lexical';

export interface VectorCandidateQuery {
  siteId: string;
  collection: string;
  fields: string[];
  /** Pre-filter from a status row rule; null when the rule is not expressible here. */
  statuses: string[] | null;
  limit: number;
  query: string;
  vector: { values: number[]; version: string; dimensions: number } | null;
  mode: VectorSearchMode;
}

export interface VectorCandidate {
  item: string;
  field: string;
  position: number;
  revision: number;
  score: number;
}

/** Reciprocal-rank fusion constant (Cormack et al.). */
const RRF_K = 60;
const HNSW_DIMENSIONS = 1024;
/** Rows per multi-row upsert (14 parameters each, far below PostgreSQL's 65,535). */
const UPSERT_BATCH = 64;

function vectorLiteral(values: number[]): string {
  return `[${values.map((v) => (Number.isFinite(v) ? v : 0)).join(',')}]`;
}

export class PgVectorStore {
  private iterativeScan: Promise<boolean> | undefined;

  constructor(private readonly db: Database) {}

  /** pgvector 0.8 added iterative index scans; setting the GUC on an older one aborts the transaction. */
  private supportsIterativeScan(): Promise<boolean> {
    this.iterativeScan ??= this.db
      .execute(sql`SELECT extversion FROM pg_extension WHERE extname = 'vector'`)
      .then((result) => {
        const rows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as Array<{ extversion?: string }>;
        const [major = 0, minor = 0] = String(rows[0]?.extversion ?? '0.0').split('.').map(Number);
        return major > 0 || minor >= 8;
      })
      .catch(() => false);
    return this.iterativeScan;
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
    let embedded = 0;
    const keep = chunks.map((c) => c.id);
    const scope = and(
      eq(retrievalChunks.siteId, item.siteId),
      eq(retrievalChunks.collection, item.collection),
      eq(retrievalChunks.itemId, item.itemId),
    );
    const removed = await this.db
      .delete(retrievalChunks)
      .where(keep.length ? and(scope, notInArray(retrievalChunks.id, keep)) : scope)
      .returning({ id: retrievalChunks.id });
    const rows = chunks.map((chunk) => {
      const slot = chunk._vectors ? Object.values(chunk._vectors)[0] : undefined;
      const vector = slot?.embeddings[0] ?? null;
      if (vector) embedded += 1;
      return {
        id: chunk.id,
        siteId: item.siteId,
        collection: item.collection,
        itemId: item.itemId,
        field: chunk.field,
        position: chunk.position,
        revision: chunk.revision,
        status: chunk.status,
        dataClasses: chunk.dataClasses,
        text: chunk.text,
        vectorVersion: vector ? chunk.vectorVersion : null,
        dimensions: vector ? vector.length : null,
        embedding: vector,
        updatedAt: new Date(),
      };
    });
    // Multi-row upserts (one statement per UPSERT_BATCH rows), not one per chunk.
    for (let at = 0; at < rows.length; at += UPSERT_BATCH) {
      await this.db
        .insert(retrievalChunks)
        .values(rows.slice(at, at + UPSERT_BATCH))
        .onConflictDoUpdate({
          target: [retrievalChunks.siteId, retrievalChunks.id],
          // Every column the id stands for: a row that somehow carries this id
          // under another collection or item is taken over whole, never left
          // half-labelled for a later removal of that other item to delete.
          set: {
            collection: sql`excluded."collection"`, itemId: sql`excluded."item_id"`, field: sql`excluded."field"`,
            position: sql`excluded."position"`, revision: sql`excluded."revision"`, status: sql`excluded."status"`,
            dataClasses: sql`excluded."data_classes"`, text: sql`excluded."text"`,
            vectorVersion: sql`excluded."vector_version"`, dimensions: sql`excluded."dimensions"`,
            embedding: sql`excluded."embedding"`, updatedAt: sql`excluded."updated_at"`,
          },
        });
    }
    return { indexed: chunks.length, removed: removed.length, embedded };
  }

  async removeItem(siteId: string, collection: string, itemId: string): Promise<number> {
    const removed = await this.db
      .delete(retrievalChunks)
      .where(and(eq(retrievalChunks.siteId, siteId), eq(retrievalChunks.collection, collection), eq(retrievalChunks.itemId, itemId)))
      .returning({ id: retrievalChunks.id });
    return removed.length;
  }

  /** Ranked chunk candidates, already restricted to the given site, collection and fields. */
  async candidates(q: VectorCandidateQuery): Promise<VectorCandidate[]> {
    if (q.fields.length === 0 || q.statuses?.length === 0) return [];
    const lexical = q.mode === 'lexical' || q.mode === 'hybrid' ? await this.lexical(q) : [];
    if (q.mode === 'lexical' || !q.vector) return lexical;
    const semantic = await this.semantic(q, q.mode === 'exact');
    if (q.mode !== 'hybrid') return semantic;
    const fused = new Map<string, VectorCandidate>();
    for (const list of [lexical, semantic]) {
      list.forEach((c, rank) => {
        const key = `${c.item}\u0000${c.field}\u0000${c.position}`;
        const prev = fused.get(key);
        const add = 1 / (RRF_K + rank + 1);
        fused.set(key, prev ? { ...prev, score: prev.score + add } : { ...c, score: add });
      });
    }
    return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, q.limit);
  }

  private scope(q: VectorCandidateQuery) {
    return and(
      eq(retrievalChunks.siteId, q.siteId),
      eq(retrievalChunks.collection, q.collection),
      inArray(retrievalChunks.field, q.fields),
      q.statuses ? inArray(retrievalChunks.status, q.statuses) : undefined,
    );
  }

  private async lexical(q: VectorCandidateQuery): Promise<VectorCandidate[]> {
    // Any term may match (OR), ranked by how many do — like the Meilisearch
    // engine, which drops terms until something matches. AND semantics left
    // every multi-word question without a candidate.
    const terms = [...new Set(q.query.toLowerCase().normalize('NFC').match(/[\p{L}\p{N}]+/gu) ?? [])].slice(0, 32);
    if (terms.length === 0) return [];
    const tsq = sql`to_tsquery('simple', ${terms.join(' | ')})`;
    const rank = sql<number>`ts_rank("tsv", ${tsq})`;
    const rows = await this.db
      .select({
        item: retrievalChunks.itemId, field: retrievalChunks.field, position: retrievalChunks.position,
        revision: retrievalChunks.revision, score: rank,
      })
      .from(retrievalChunks)
      .where(and(this.scope(q), sql`"tsv" @@ ${tsq}`))
      .orderBy(sql`${rank} desc`, retrievalChunks.id)
      .limit(q.limit);
    return rows.map((r) => ({ ...r, score: Number(r.score) }));
  }

  private async semantic(q: VectorCandidateQuery, exact: boolean): Promise<VectorCandidate[]> {
    const vector = q.vector!;
    const literal = vectorLiteral(vector.values);
    const useHnsw = !exact && vector.dimensions === HNSW_DIMENSIONS;
    const distance = useHnsw
      ? sql`("embedding"::vector(1024)) <=> ${literal}::vector(1024)`
      : sql`"embedding" <=> ${literal}::vector`;
    const iterative = !exact && useHnsw && (await this.supportsIterativeScan());
    return this.db.transaction(async (tx) => {
      if (exact) {
        await tx.execute(sql`SET LOCAL enable_indexscan = off`);
      } else if (iterative) {
        // Keep scanning the graph until the filtered window fills (pgvector >= 0.8).
        await tx.execute(sql`SET LOCAL hnsw.iterative_scan = relaxed_order`);
      }
      const rows = await tx
        .select({
          item: retrievalChunks.itemId, field: retrievalChunks.field, position: retrievalChunks.position,
          revision: retrievalChunks.revision, score: sql<number>`1 - (${distance})`,
        })
        .from(retrievalChunks)
        .where(and(
          this.scope(q),
          eq(retrievalChunks.vectorVersion, vector.version),
          useHnsw ? eq(retrievalChunks.dimensions, HNSW_DIMENSIONS) : undefined,
        ))
        // Tie-break on the chunk id: without it, equal distances come back in
        // heap order, which hidden rows change (paired-corpus control, R01).
        .orderBy(distance, retrievalChunks.id)
        .limit(q.limit);
      // Inside a request transaction this is a savepoint, and SET LOCAL lasts
      // until the OUTER transaction ends: restore the planner settings so the
      // rest of the request does not run without index scans.
      if (exact) await tx.execute(sql`SET LOCAL enable_indexscan TO DEFAULT`);
      else if (iterative) await tx.execute(sql`SET LOCAL hnsw.iterative_scan TO DEFAULT`);
      return rows.map((r) => ({ ...r, score: Number(r.score) }));
    });
  }
}
