/**
 * Retrieval chunk index — the minimum index lifecycle every engine shares
 * (ADR-016, R03; B181).
 *
 * One physical index per site and collection, next to the full-text one:
 * `{siteId}__{collection}__rag`. Each document is a *chunk*: text from exactly
 * one field of one item, so a query can be restricted to the fields a caller
 * may read before anything is ranked (decision 7).
 *
 * Lifecycle:
 *
 *  - **Reconcile, don't replay.** A job never carries the content it indexes.
 *    {@link reconcileRetrievalItem} re-reads the item row and writes the chunks
 *    for its current state, so jobs can arrive out of order, be retried or be
 *    duplicated: the last one to run always leaves the current state.
 *  - **Versioned.** Every chunk records the item `version` it was built from.
 *    Retrieval drops a chunk whose version is not the item's current one
 *    (`RetrievalService`), so a stale index never answers for new content.
 *  - **Upsert and remove.** Chunk ids are deterministic per item, field and
 *    position; chunks the current state no longer produces are deleted. A
 *    deleted item loses all of its chunks.
 *  - **Policy at write time.** Only fields whose data classes hold an `index`
 *    grant (B179) are chunked. Encrypted fields never are: the indexer reads
 *    stored data and cannot (and must not) decrypt it.
 *  - **Retry.** Failures propagate to the queue, which retries the job.
 *  - **Rebuild.** {@link rebuildRetrievalIndex} reconciles every live item and
 *    removes chunks of items that no longer exist.
 */

import type { SearchIndexSettings, SearchProvider } from '@lumibase/runtime';
import { searchIndexName } from '@lumibase/runtime';
import { isRichTextDocument, richTextToPlainText } from '@lumibase/contracts/richtext';
import type { RetrievalDataClass } from '@lumibase/contracts/platform';
import { collections, fields as fieldsTable, items, scopeSite, type Database } from '@lumibase/database';
import { and, asc, eq, gt, isNull } from 'drizzle-orm';
import { fieldDataClasses, mayIndex, mayTransfer, type RetrievalPolicy } from './retrieval-policy';

/** Characters per chunk. Paragraphs are kept whole when they fit. */
export const CHUNK_MAX_CHARS = 1200;
/** Chunks per item and field; text beyond it is not indexed. */
export const MAX_CHUNKS_PER_FIELD = 32;

export function retrievalIndexName(siteId: string, collection: string): string {
  return `${searchIndexName(siteId, collection)}__rag`;
}

/** Field types whose value is text worth retrieving. */
const TEXT_TYPES = new Set(['string', 'text', 'richtext', 'rich_text', 'markdown', 'wysiwyg', 'html']);

export interface IndexableField {
  name: string;
  type: string;
  classification: string;
  encrypted: boolean;
  searchable: boolean;
}

export interface RetrievalChunk extends Record<string, unknown> {
  /** Primary key. No other attribute may end in `id`: Meilisearch infers the key from the name. */
  id: string;
  /** Source item id. */
  item: string;
  collection: string;
  field: string;
  position: number;
  /** Item `version` the chunk was built from. */
  revision: number;
  /** Item status at that version; lets a status row rule pre-filter candidates. */
  status: string;
  dataClasses: RetrievalDataClass[];
  text: string;
  /** `model@dimensions` of the vector, or null when the chunk has none. */
  vectorVersion: string | null;
  /**
   * Meilisearch user-provided vectors, explicit form. A chunk that may not be
   * embedded carries `embeddings: []` (no vector); a bare `null` is rejected by
   * Meilisearch 1.11+ for a userProvided embedder. Needs Meilisearch >= 1.11.
   */
  _vectors?: Record<string, { embeddings: number[][]; regenerate: false }>;
}

/** Plain text of a field value, or null when it carries no retrievable text. */
export function fieldText(value: unknown): string | null {
  if (typeof value === 'string') return value.trim() ? value : null;
  if (isRichTextDocument(value)) {
    const text = richTextToPlainText(value);
    return text.trim() ? text : null;
  }
  return null;
}

/** Split text into chunks of at most `max` characters, on paragraph, then sentence, then word boundaries. */
export function chunkText(text: string, max = CHUNK_MAX_CHARS): string[] {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  if (!normalized) return [];
  if (normalized.length <= max) return [normalized];
  const pieces: string[] = [];
  for (const paragraph of normalized.split(/\n{2,}/)) {
    if (paragraph.length <= max) {
      pieces.push(paragraph.trim());
      continue;
    }
    for (const sentence of paragraph.split(/(?<=[.!?。])\s+/)) {
      if (sentence.length <= max) {
        pieces.push(sentence.trim());
        continue;
      }
      let rest = sentence;
      while (rest.length > max) {
        const cut = rest.lastIndexOf(' ', max);
        const at = cut > max / 2 ? cut : max;
        pieces.push(rest.slice(0, at).trim());
        rest = rest.slice(at);
      }
      if (rest.trim()) pieces.push(rest.trim());
    }
  }
  const chunks: string[] = [];
  let current = '';
  for (const piece of pieces.filter(Boolean)) {
    if (!current) current = piece;
    else if (current.length + 2 + piece.length <= max) current = `${current}\n\n${piece}`;
    else {
      chunks.push(current);
      current = piece;
    }
  }
  if (current) chunks.push(current);
  return chunks;
}

async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Deterministic, engine-safe id: item ids are caller-chosen and may hold any character. */
export async function chunkId(itemId: string, field: string, position: number): Promise<string> {
  return `c_${(await sha256Hex(`${itemId}\u0000${field}\u0000${position}`)).slice(0, 40)}`;
}

/** Quote a value for a Meilisearch filter. */
export function filterString(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/** Engine embedder name for a vector version: one per model and size, never reused across them. */
export function embedderName(model: string, dimensions: number): string {
  return `lb_${model.replace(/[^A-Za-z0-9]/g, '_')}_${dimensions}`;
}

export interface ChunkEmbedder {
  model: string;
  dimensions: number;
  /** Where the text goes; checked against the transfer grants of every chunk. */
  destinationId: string;
  embed(texts: string[]): Promise<number[][]>;
}

export interface ItemSnapshot {
  siteId: string;
  collection: string;
  itemId: string;
  version: number;
  status: string;
  data: Record<string, unknown>;
}

/** Chunks for the item's current state under the policy. */
export async function buildItemChunks(
  item: ItemSnapshot,
  itemFields: readonly IndexableField[],
  policy: RetrievalPolicy,
): Promise<RetrievalChunk[]> {
  const chunks: RetrievalChunk[] = [];
  for (const field of itemFields) {
    if (field.encrypted || !field.searchable || !TEXT_TYPES.has(field.type)) continue;
    const dataClasses = fieldDataClasses(field);
    if (!mayIndex(policy, dataClasses)) continue;
    const text = fieldText(item.data[field.name]);
    if (!text) continue;
    const parts = chunkText(text).slice(0, MAX_CHUNKS_PER_FIELD);
    for (const [position, part] of parts.entries()) {
      chunks.push({
        id: await chunkId(item.itemId, field.name, position),
        item: item.itemId,
        collection: item.collection,
        field: field.name,
        position,
        revision: item.version,
        status: item.status,
        dataClasses,
        text: part,
        vectorVersion: null,
      });
    }
  }
  return chunks;
}

/**
 * Attach vectors to the chunks whose data classes may go to the embedder's
 * destination (B179); the others get an explicit `null`. Returns how many were
 * embedded. Vectors are versioned `model@dimensions`.
 */
export async function embedChunks(
  chunks: RetrievalChunk[],
  policy: RetrievalPolicy,
  embedder: ChunkEmbedder,
): Promise<number> {
  const name = embedderName(embedder.model, embedder.dimensions);
  const eligible = chunks.filter((c) => mayTransfer(policy, c.dataClasses, embedder.destinationId));
  const vectors = eligible.length > 0 ? await embedder.embed(eligible.map((c) => c.text)) : [];
  const byId = new Map(eligible.map((c, i) => [c.id, vectors[i]!]));
  let embedded = 0;
  for (const chunk of chunks) {
    const vector = byId.get(chunk.id);
    chunk._vectors = { [name]: { embeddings: vector ? [vector] : [], regenerate: false } };
    chunk.vectorVersion = vector ? `${embedder.model}@${embedder.dimensions}` : null;
    if (vector) embedded += 1;
  }
  return embedded;
}

/** Index settings for a chunk index; `embedder` adds the user-provided vector store. */
export function chunkIndexSettings(embedder?: Pick<ChunkEmbedder, 'model' | 'dimensions'> | null): SearchIndexSettings {
  return {
    searchableAttributes: ['text'],
    filterableAttributes: ['item', 'field', 'collection', 'status', 'vectorVersion'],
    displayedAttributes: ['id', 'item', 'collection', 'field', 'position', 'revision', 'vectorVersion'],
    ...(embedder
      ? { embedders: { [embedderName(embedder.model, embedder.dimensions)]: { source: 'userProvided', dimensions: embedder.dimensions } } }
      : {}),
  };
}

/** Ids of the chunks currently indexed for an item. A missing index has none. */
async function indexedChunkIds(search: SearchProvider, indexName: string, itemId: string): Promise<string[]> {
  try {
    const result = await search.search<{ id: string }>(indexName, '', {
      filter: `item = ${filterString(itemId)}`,
      limit: 1000,
      attributesToRetrieve: ['id'],
    });
    return result.hits.map((h) => h.id);
  } catch {
    return [];
  }
}

export interface ChunkSyncResult {
  indexed: number;
  removed: number;
  embedded: number;
}

/** Upsert the item's chunks and delete the ones its current state no longer produces. */
export async function syncItemChunks(
  search: SearchProvider,
  item: ItemSnapshot,
  itemFields: readonly IndexableField[],
  policy: RetrievalPolicy,
  embedder?: ChunkEmbedder | null,
  configured?: Set<string>,
): Promise<ChunkSyncResult> {
  const indexName = retrievalIndexName(item.siteId, item.collection);
  const chunks = await buildItemChunks(item, itemFields, policy);
  const embedded = embedder ? await embedChunks(chunks, policy, embedder) : 0;
  const settingsKey = `${indexName}#${embedder ? embedderName(embedder.model, embedder.dimensions) : 'lexical'}`;
  if (!configured?.has(settingsKey)) {
    await search.configureIndex(indexName, chunkIndexSettings(embedder));
    configured?.add(settingsKey);
  }
  const existing = await indexedChunkIds(search, indexName, item.itemId);
  if (chunks.length > 0) await search.index(indexName, chunks);
  const keep = new Set(chunks.map((c) => c.id));
  const obsolete = existing.filter((id) => !keep.has(id));
  if (obsolete.length > 0) await search.delete(indexName, obsolete);
  return { indexed: chunks.length, removed: obsolete.length, embedded };
}

export async function removeItemChunks(
  search: SearchProvider,
  siteId: string,
  collection: string,
  itemId: string,
): Promise<number> {
  const indexName = retrievalIndexName(siteId, collection);
  const existing = await indexedChunkIds(search, indexName, itemId);
  if (existing.length > 0) await search.delete(indexName, existing);
  return existing.length;
}

/** Retrievable fields of a collection, site-scoped. `null` when the collection does not exist. */
export async function readIndexableFields(
  db: Database,
  siteId: string,
  collection: string,
): Promise<{ collectionId: string; fields: IndexableField[] } | null> {
  const [coll] = await db
    .select({ id: collections.id })
    .from(collections)
    .where(and(scopeSite(collections.siteId, siteId), eq(collections.name, collection)))
    .limit(1);
  if (!coll) return null;
  const rows = await db
    .select({
      name: fieldsTable.name,
      type: fieldsTable.type,
      classification: fieldsTable.classification,
      encrypted: fieldsTable.encrypted,
      searchable: fieldsTable.searchable,
    })
    .from(fieldsTable)
    .where(and(scopeSite(fieldsTable.siteId, siteId), eq(fieldsTable.collectionId, coll.id)));
  return { collectionId: coll.id, fields: rows };
}

export interface RetrievalIndexerDeps {
  /** System-scope connection: jobs of several sites share a queue. */
  db: Database;
  /** Meilisearch chunk index (engine `meili`). */
  search?: SearchProvider;
  /** pgvector chunk store (engine `pgvector`, R05). */
  vectorStore?: ChunkStore;
  policyFor(siteId: string): Promise<RetrievalPolicy>;
  /** Document embedder for a site, or null for a lexical-only index. */
  embedderFor?(siteId: string): Promise<ChunkEmbedder | null>;
  configured?: Set<string>;
}

/** The pgvector store's lifecycle surface (`retrieval-vector-store.ts`). */
export interface ChunkStore {
  syncItem(item: ItemSnapshot, fields: readonly IndexableField[], policy: RetrievalPolicy, embedder?: ChunkEmbedder | null): Promise<ChunkSyncResult>;
  removeItem(siteId: string, collection: string, itemId: string): Promise<number>;
}

async function removeEverywhere(deps: RetrievalIndexerDeps, ref: ItemRef): Promise<ChunkSyncResult> {
  let removed = 0;
  if (deps.search) removed += await removeItemChunks(deps.search, ref.siteId, ref.collection, ref.id);
  if (deps.vectorStore) removed += await deps.vectorStore.removeItem(ref.siteId, ref.collection, ref.id);
  return { indexed: 0, removed, embedded: 0 };
}

export interface ItemRef {
  siteId: string;
  collection: string;
  id: string;
}

/**
 * Bring an item's chunks in line with its current row. Safe to call any number
 * of times, in any order, for any job about the item.
 */
export async function reconcileRetrievalItem(deps: RetrievalIndexerDeps, ref: ItemRef): Promise<ChunkSyncResult> {
  const meta = await readIndexableFields(deps.db, ref.siteId, ref.collection);
  if (!meta) return removeEverywhere(deps, ref);
  const [row] = await deps.db
    .select({ data: items.data, version: items.version, status: items.status, deletedAt: items.deletedAt })
    .from(items)
    .where(and(scopeSite(items.siteId, ref.siteId), eq(items.collectionId, meta.collectionId), eq(items.id, ref.id)))
    .limit(1);
  if (!row || row.deletedAt) return removeEverywhere(deps, ref);
  const policy = await deps.policyFor(ref.siteId);
  const embedder = deps.embedderFor ? await deps.embedderFor(ref.siteId) : null;
  const snapshot: ItemSnapshot = {
    siteId: ref.siteId,
    collection: ref.collection,
    itemId: ref.id,
    version: row.version,
    status: row.status,
    data: (row.data ?? {}) as Record<string, unknown>,
  };
  let result: ChunkSyncResult = { indexed: 0, removed: 0, embedded: 0 };
  if (deps.search) result = await syncItemChunks(deps.search, snapshot, meta.fields, policy, embedder, deps.configured);
  if (deps.vectorStore) result = await deps.vectorStore.syncItem(snapshot, meta.fields, policy, embedder);
  return result;
}

/** Reconcile every live item of a collection, then drop chunks of items that are gone. */
export async function rebuildRetrievalIndex(
  deps: RetrievalIndexerDeps,
  siteId: string,
  collection: string,
  batchSize = 100,
): Promise<{ items: number; orphansRemoved: number }> {
  const meta = await readIndexableFields(deps.db, siteId, collection);
  if (!meta) return { items: 0, orphansRemoved: 0 };
  const live = new Set<string>();
  let after: string | null = null;
  for (;;) {
    const rows: Array<{ id: string }> = await deps.db
      .select({ id: items.id })
      .from(items)
      .where(and(
        scopeSite(items.siteId, siteId),
        eq(items.collectionId, meta.collectionId),
        isNull(items.deletedAt),
        after === null ? undefined : gt(items.id, after),
      ))
      .orderBy(asc(items.id))
      .limit(batchSize);
    if (rows.length === 0) break;
    for (const { id } of rows) {
      live.add(id);
      await reconcileRetrievalItem(deps, { siteId, collection, id });
    }
    after = rows[rows.length - 1]!.id;
  }
  if (!deps.search) return { items: live.size, orphansRemoved: 0 };
  const indexName = retrievalIndexName(siteId, collection);
  const orphans = new Set<string>();
  for (let offset = 0; ; offset += 1000) {
    let hits: Array<{ id: string; item: string }>;
    try {
      ({ hits } = await deps.search.search<{ id: string; item: string }>(indexName, '', {
        limit: 1000, offset, attributesToRetrieve: ['id', 'item'],
      }));
    } catch {
      break;
    }
    for (const hit of hits) if (!live.has(hit.item)) orphans.add(hit.id);
    if (hits.length < 1000) break;
  }
  if (orphans.size > 0) await deps.search.delete(indexName, [...orphans]);
  return { items: live.size, orphansRemoved: orphans.size };
}
