/**
 * Postgres-backed {@link EmbeddingCache} (`lumibase_retrieval_embeddings`,
 * migration 0059): the vectors the retrieval indexer already paid for, per
 * chunk, with the text hash and vector version they belong to. Every
 * statement filters on `site_id` (and runs under RLS).
 */

import { retrievalEmbeddings, type Database } from '@lumibase/database';
import { and, eq, inArray, notInArray } from 'drizzle-orm';
import type { EmbeddingCache, EmbeddingCacheEntry } from './retrieval-index';

/** Ids per `IN (…)` list: one bound parameter each. */
const LOAD_CHUNK = 500;

export class PgEmbeddingCache implements EmbeddingCache {
  constructor(private readonly db: Database) {}

  async load(siteId: string, chunkIds: readonly string[]): Promise<Map<string, EmbeddingCacheEntry>> {
    const out = new Map<string, EmbeddingCacheEntry>();
    const ids = [...new Set(chunkIds)];
    for (let at = 0; at < ids.length; at += LOAD_CHUNK) {
      const rows = await this.db
        .select({
          id: retrievalEmbeddings.id,
          collection: retrievalEmbeddings.collection,
          itemId: retrievalEmbeddings.itemId,
          contentHash: retrievalEmbeddings.contentHash,
          vectorVersion: retrievalEmbeddings.vectorVersion,
          embedding: retrievalEmbeddings.embedding,
        })
        .from(retrievalEmbeddings)
        .where(and(eq(retrievalEmbeddings.siteId, siteId), inArray(retrievalEmbeddings.id, ids.slice(at, at + LOAD_CHUNK))));
      for (const row of rows) out.set(row.id, row);
    }
    return out;
  }

  async store(siteId: string, entries: readonly EmbeddingCacheEntry[]): Promise<void> {
    for (const entry of entries) {
      const row = {
        id: entry.id,
        siteId,
        collection: entry.collection,
        itemId: entry.itemId,
        contentHash: entry.contentHash,
        vectorVersion: entry.vectorVersion,
        embedding: entry.embedding,
        updatedAt: new Date(),
      };
      await this.db
        .insert(retrievalEmbeddings)
        .values(row)
        .onConflictDoUpdate({
          target: [retrievalEmbeddings.siteId, retrievalEmbeddings.id],
          set: {
            collection: row.collection, itemId: row.itemId, contentHash: row.contentHash,
            vectorVersion: row.vectorVersion, embedding: row.embedding, updatedAt: row.updatedAt,
          },
        });
    }
  }

  async prune(siteId: string, collection: string, itemId: string, keep: readonly string[]): Promise<void> {
    const scope = and(
      eq(retrievalEmbeddings.siteId, siteId),
      eq(retrievalEmbeddings.collection, collection),
      eq(retrievalEmbeddings.itemId, itemId),
    );
    await this.db
      .delete(retrievalEmbeddings)
      .where(keep.length ? and(scope, notInArray(retrievalEmbeddings.id, [...keep])) : scope);
  }
}
