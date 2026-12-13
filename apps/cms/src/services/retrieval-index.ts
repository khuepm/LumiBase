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
 *
 * Cost (security hardening; every vector is a paid provider call):
 *
 *  - **Change detection.** Each embedded chunk is cached in
 *    `lumibase_retrieval_embeddings` with the SHA-256 of its text and the
 *    `model@dimensions` version ({@link EmbeddingCache}). A chunk whose hash and
 *    version still match reuses its vector; only new or changed text goes to
 *    the provider. The cache is written right after the provider answers and
 *    BEFORE the engine write, so a job retried after an engine failure does
 *    not pay again.
 *  - **Budget.** The embedder the indexer gets is charged to the site's
 *    embedding quota before every call (`embedding-quota.ts`). A refusal
 *    degrades, it does not delete: the current revision is still written
 *    (lexically, with any cached vectors) and the items are deferred
 *    ({@link ReconcileBatchResult.deferred}) instead of failing the job.
 *  - **Bounds.** At most {@link MAX_INDEXED_FIELDS_PER_ITEM} fields,
 *    {@link MAX_CHUNKS_PER_FIELD} chunks per field and
 *    {@link MAX_CHUNKS_PER_ITEM} chunks in all are indexed per item, and a
 *    provider request carries at most {@link MAX_TEXTS_PER_EMBED_REQUEST}
 *    texts. {@link reconcileRetrievalItems} embeds the chunks of many items (a
 *    bulk write) in as few requests as that allows.
 */

import type { CacheProvider, SearchIndexSettings, SearchProvider } from '@lumibase/runtime';
import { searchIndexName } from '@lumibase/runtime';
import { isRichTextDocument, richTextToPlainText } from '@lumibase/contracts/richtext';
import type { RetrievalDataClass } from '@lumibase/contracts/platform';
import { collections, fields as fieldsTable, items, scopeSite, type Database } from '@lumibase/database';
import { and, asc, eq, gt, inArray, isNull } from 'drizzle-orm';
import { isEmbeddingQuotaError, type EmbeddingQuotaError } from './embedding-quota';
import { fieldDataClasses, mayIndex, mayTransfer, type RetrievalPolicy } from './retrieval-policy';

/** Characters per chunk. Paragraphs are kept whole when they fit. */
export const CHUNK_MAX_CHARS = 1200;
/** Chunks per item and field; text beyond it is not indexed. */
export const MAX_CHUNKS_PER_FIELD = 32;
/** Text fields indexed per item, in field order; further fields are not indexed. */
export const MAX_INDEXED_FIELDS_PER_ITEM = 16;
/** Chunks per item over all its fields (~150k characters); text beyond it is not indexed. */
export const MAX_CHUNKS_PER_ITEM = 128;
/**
 * Texts per embedding provider request. Below every supported provider's
 * input limit (Workers AI: 100; Voyage: 1000; OpenAI: 2048), and at
 * {@link CHUNK_MAX_CHARS} per text well inside their per-request token limits.
 */
export const MAX_TEXTS_PER_EMBED_REQUEST = 96;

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

export async function sha256Hex(input: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Deterministic, engine-safe id: item ids are caller-chosen and may hold any
 * character. The collection is part of it: the pgvector store keys chunks by
 * `(site_id, id)` across collections, and an item id freed in one collection
 * can be reused in another while the first one's chunks still exist.
 */
export async function chunkId(collection: string, itemId: string, field: string, position: number): Promise<string> {
  return `c_${(await sha256Hex(`${collection}\u0000${itemId}\u0000${field}\u0000${position}`)).slice(0, 40)}`;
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
  let indexedFields = 0;
  for (const field of itemFields) {
    if (field.encrypted || !field.searchable || !TEXT_TYPES.has(field.type)) continue;
    const dataClasses = fieldDataClasses(field);
    if (!mayIndex(policy, dataClasses)) continue;
    const text = fieldText(item.data[field.name]);
    if (!text) continue;
    if (indexedFields >= MAX_INDEXED_FIELDS_PER_ITEM) {
      console.warn('[retrieval-index] item has more text fields than are indexed; the rest are skipped', {
        siteId: item.siteId, collection: item.collection, max: MAX_INDEXED_FIELDS_PER_ITEM,
      });
      break;
    }
    indexedFields += 1;
    if (chunks.length >= MAX_CHUNKS_PER_ITEM) break;
    const room = MAX_CHUNKS_PER_ITEM - chunks.length;
    const parts = chunkText(text).slice(0, Math.min(MAX_CHUNKS_PER_FIELD, room));
    for (const [position, part] of parts.entries()) {
      chunks.push({
        id: await chunkId(item.collection, item.itemId, field.name, position),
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

/** A cached vector of one chunk (`lumibase_retrieval_embeddings`). */
export interface EmbeddingCacheEntry {
  /** Chunk id. */
  id: string;
  collection: string;
  itemId: string;
  /** SHA-256 hex of the chunk text. */
  contentHash: string;
  /** `model@dimensions`. */
  vectorVersion: string;
  embedding: number[];
}

/**
 * Where computed vectors are kept between jobs, so unchanged text is never
 * embedded twice. Every method is scoped to one site.
 */
export interface EmbeddingCache {
  load(siteId: string, chunkIds: readonly string[]): Promise<Map<string, EmbeddingCacheEntry>>;
  store(siteId: string, entries: readonly EmbeddingCacheEntry[]): Promise<void>;
  /** Drop an item's entries except `keep` (all of them when `keep` is empty). */
  prune(siteId: string, collection: string, itemId: string, keep: readonly string[]): Promise<void>;
}

export function vectorVersionOf(embedder: Pick<ChunkEmbedder, 'model' | 'dimensions'>): string {
  return `${embedder.model}@${embedder.dimensions}`;
}

/**
 * Attach vectors to the chunks whose data classes may go to the embedder's
 * destination (B179); the others get no vector. Returns how many have one.
 * Vectors are versioned `model@dimensions`.
 *
 * With a `cache`, a chunk whose text hash and vector version match a cached
 * entry reuses it; only the rest go to the provider, identical texts once, at
 * most {@link MAX_TEXTS_PER_EMBED_REQUEST} per request, and each answer is
 * cached before the next request (so a refusal or failure mid-way keeps what
 * was already paid for). The chunks may belong to several items of one site.
 */
export async function embedChunks(
  chunks: RetrievalChunk[],
  policy: RetrievalPolicy,
  embedder: ChunkEmbedder,
  cache?: EmbeddingCache | null,
): Promise<number> {
  const outcome = await embedChunksWithinBudget(chunks, policy, embedder, cache);
  if (outcome.refused) throw outcome.refused;
  return outcome.embedded;
}

export interface EmbedOutcome {
  /** Chunks that carry a vector. */
  embedded: number;
  /** The budget refusal that stopped embedding, or null. */
  refused: EmbeddingQuotaError | null;
  /** Ids of eligible chunks left without a vector by the refusal. */
  pending: Set<string>;
}

/**
 * {@link embedChunks}, except that a budget refusal does not throw: every
 * chunk still gets its `_vectors` slot (cached or already embedded vectors
 * kept, the rest none), so the caller can write the current revision
 * lexically and embed the `pending` chunks later.
 */
export async function embedChunksWithinBudget(
  chunks: RetrievalChunk[],
  policy: RetrievalPolicy,
  embedder: ChunkEmbedder,
  cache?: EmbeddingCache | null,
): Promise<EmbedOutcome> {
  const name = embedderName(embedder.model, embedder.dimensions);
  const version = vectorVersionOf(embedder);
  const eligible = chunks.filter((c) => mayTransfer(policy, c.dataClasses, embedder.destinationId));
  const hashes = await Promise.all(eligible.map((c) => sha256Hex(c.text)));
  const cached = cache && eligible.length > 0 ? await cache.load(policy.siteId, eligible.map((c) => c.id)) : new Map<string, EmbeddingCacheEntry>();
  const byId = new Map<string, number[]>();
  // Texts to embed, once per distinct text: hash → chunks that need it.
  const pending = new Map<string, { text: string; chunks: RetrievalChunk[] }>();
  eligible.forEach((chunk, i) => {
    const hash = hashes[i]!;
    const entry = cached.get(chunk.id);
    if (entry && entry.contentHash === hash && entry.vectorVersion === version && entry.embedding.length === embedder.dimensions) {
      byId.set(chunk.id, entry.embedding);
      return;
    }
    const slot = pending.get(hash);
    if (slot) slot.chunks.push(chunk);
    else pending.set(hash, { text: chunk.text, chunks: [chunk] });
  });
  // Work list of provider requests. A request refused only because it alone is
  // larger than the whole daily budget is split in two and retried, so a
  // tightened budget never drops texts that each fit; a single text that does
  // not fit, or any other refusal, stops embedding.
  const work: Array<Array<[string, { text: string; chunks: RetrievalChunk[] }]>> = [];
  const todo = [...pending.entries()];
  for (let at = 0; at < todo.length; at += MAX_TEXTS_PER_EMBED_REQUEST) work.push(todo.slice(at, at + MAX_TEXTS_PER_EMBED_REQUEST));
  let refused: EmbeddingQuotaError | null = null;
  while (work.length > 0) {
    const batch = work.shift()!;
    let vectors: number[][];
    try {
      vectors = await embedder.embed(batch.map(([, slot]) => slot.text));
    } catch (err) {
      if (!isEmbeddingQuotaError(err)) throw err;
      if (tooLargeForTheDay(err) && batch.length > 1) {
        const half = Math.ceil(batch.length / 2);
        work.unshift(batch.slice(0, half), batch.slice(half));
        continue;
      }
      refused = err;
      break;
    }
    if (vectors.length !== batch.length) {
      throw new Error(`Embedding provider returned ${vectors.length} vectors for ${batch.length} texts`);
    }
    const entries: EmbeddingCacheEntry[] = [];
    batch.forEach(([hash, slot], i) => {
      const vector = vectors[i]!;
      for (const chunk of slot.chunks) {
        byId.set(chunk.id, vector);
        entries.push({
          id: chunk.id, collection: chunk.collection, itemId: chunk.item, contentHash: hash, vectorVersion: version, embedding: vector,
        });
      }
    });
    if (cache) await cache.store(policy.siteId, entries);
  }
  let embedded = 0;
  for (const chunk of chunks) {
    const vector = byId.get(chunk.id);
    chunk._vectors = { [name]: { embeddings: vector ? [vector] : [], regenerate: false } };
    chunk.vectorVersion = vector ? version : null;
    if (vector) embedded += 1;
  }
  const missing = new Set(eligible.filter((c) => !byId.has(c.id)).map((c) => c.id));
  return { embedded, refused, pending: refused ? missing : new Set() };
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
  const chunks = await buildItemChunks(item, itemFields, policy);
  if (embedder) await embedChunks(chunks, policy, embedder);
  return writeItemChunks(search, item, chunks, embedder, configured);
}

/** Write already built (and embedded) chunks of an item to the Meilisearch chunk index. */
export async function writeItemChunks(
  search: SearchProvider,
  item: ItemSnapshot,
  chunks: RetrievalChunk[],
  embedder?: Pick<ChunkEmbedder, 'model' | 'dimensions'> | null,
  configured?: Set<string>,
): Promise<ChunkSyncResult> {
  const indexName = retrievalIndexName(item.siteId, item.collection);
  const embedded = chunks.filter((c) => c.vectorVersion !== null).length;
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
    .where(and(scopeSite(fieldsTable.siteId, siteId), eq(fieldsTable.collectionId, coll.id)))
    // Field order decides which fields fall under MAX_INDEXED_FIELDS_PER_ITEM: keep it stable.
    .orderBy(asc(fieldsTable.sortOrder), asc(fieldsTable.name));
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
  /** Vectors already paid for (`lumibase_retrieval_embeddings`); without it every chunk is embedded. */
  embeddingCache?: EmbeddingCache;
  /** The runtime's counter: one pending deferral per item (`content-indexing-worker.ts`). */
  cache?: CacheProvider;
  configured?: Set<string>;
  /** The same indexer on the site's own database (#1110). Rejects when that database cannot be resolved. */
  forSite?(siteId: string): Promise<RetrievalIndexerDeps>;
}

/** The pgvector store's lifecycle surface (`retrieval-vector-store.ts`). */
export interface ChunkStore {
  syncItem(item: ItemSnapshot, fields: readonly IndexableField[], policy: RetrievalPolicy, embedder?: ChunkEmbedder | null): Promise<ChunkSyncResult>;
  /** Write already built (and embedded) chunks of an item and delete the rest. */
  writeItem(item: ItemSnapshot, chunks: readonly RetrievalChunk[]): Promise<ChunkSyncResult>;
  removeItem(siteId: string, collection: string, itemId: string): Promise<number>;
}

async function removeEverywhere(deps: RetrievalIndexerDeps, ref: ItemRef): Promise<ChunkSyncResult> {
  let removed = 0;
  if (deps.search) removed += await removeItemChunks(deps.search, ref.siteId, ref.collection, ref.id);
  if (deps.vectorStore) removed += await deps.vectorStore.removeItem(ref.siteId, ref.collection, ref.id);
  if (deps.embeddingCache) await deps.embeddingCache.prune(ref.siteId, ref.collection, ref.id, []);
  return { indexed: 0, removed, embedded: 0 };
}

export interface ItemRef {
  siteId: string;
  collection: string;
  id: string;
}

/** Most item ids one {@link reconcileRetrievalItems} call (and one `retrieval:reconcile` job) carries. */
export const MAX_RECONCILE_BATCH = 100;
/**
 * Most chunks embedded and written together inside one reconcile call; a
 * larger batch is processed in groups (100 items × 128 chunks would otherwise
 * hold 12,800 vectors in memory, ~100 MB at 1024 dimensions).
 */
export const MAX_CHUNKS_PER_RECONCILE = 1024;

export interface ReconcileBatchResult {
  /** Per reconciled item id. */
  results: Map<string, ChunkSyncResult>;
  /**
   * Items whose vectors the embedding budget refused (`AI_EMBEDDING_*`).
   * Their current revision IS written — chunks with cached vectors keep them,
   * the rest are lexical only — so they stay retrievable; reconcile them again
   * later to fill in the vectors. `null`: none.
   */
  deferred: { ids: string[]; error: EmbeddingQuotaError } | null;
}

/**
 * Bring the chunks of several items of one collection in line with their
 * current rows, embedding every item's new or changed text together (in as
 * few provider requests as {@link MAX_TEXTS_PER_EMBED_REQUEST} allows). Safe
 * to call any number of times, in any order.
 *
 * A budget refusal does not throw and does not delete: every live item's
 * current revision is written (vectors the budget refused are left out) and
 * the items missing vectors are returned as `deferred`. Any other failure
 * throws, after the items that could be written were written, so the queue
 * retries the job.
 */
export async function reconcileRetrievalItems(
  deps: RetrievalIndexerDeps,
  siteId: string,
  collection: string,
  itemIds: readonly string[],
): Promise<ReconcileBatchResult> {
  const ids = [...new Set(itemIds)];
  if (ids.length > MAX_RECONCILE_BATCH) {
    throw new Error(`reconcileRetrievalItems takes at most ${MAX_RECONCILE_BATCH} items, got ${ids.length}`);
  }
  const results = new Map<string, ChunkSyncResult>();
  if (ids.length === 0) return { results, deferred: null };
  const meta = await readIndexableFields(deps.db, siteId, collection);
  if (!meta) {
    for (const id of ids) results.set(id, await removeEverywhere(deps, { siteId, collection, id }));
    return { results, deferred: null };
  }
  const rows = await deps.db
    .select({ id: items.id, data: items.data, version: items.version, status: items.status, deletedAt: items.deletedAt })
    .from(items)
    .where(and(scopeSite(items.siteId, siteId), eq(items.collectionId, meta.collectionId), inArray(items.id, ids)));
  const live = new Map(rows.filter((r) => !r.deletedAt).map((r) => [r.id, r]));
  for (const id of ids) {
    if (!live.has(id)) results.set(id, await removeEverywhere(deps, { siteId, collection, id }));
  }
  if (live.size === 0) return { results, deferred: null };

  const policy = await deps.policyFor(siteId);
  const embedder = deps.embedderFor ? await deps.embedderFor(siteId) : null;
  const built: Array<{ snapshot: ItemSnapshot; chunks: RetrievalChunk[] }> = [];
  for (const id of ids) {
    const row = live.get(id);
    if (!row) continue;
    const snapshot: ItemSnapshot = {
      siteId, collection, itemId: id, version: row.version, status: row.status,
      data: (row.data ?? {}) as Record<string, unknown>,
    };
    built.push({ snapshot, chunks: await buildItemChunks(snapshot, meta.fields, policy) });
  }
  // Groups of at most MAX_CHUNKS_PER_RECONCILE chunks: one group's vectors are
  // in memory at a time, and each group is written before the next is embedded.
  const groups: Array<typeof built> = [];
  let size = Infinity;
  for (const entry of built) {
    if (size + entry.chunks.length > MAX_CHUNKS_PER_RECONCILE) {
      groups.push([]);
      size = 0;
    }
    groups[groups.length - 1]!.push(entry);
    size += entry.chunks.length;
  }
  let refused: EmbeddingQuotaError | null = null;
  const deferredIds: string[] = [];
  let failure: unknown = null;
  for (const group of groups) {
    const chunks = group.flatMap((b) => b.chunks);
    let pending = new Set<string>();
    if (embedder && !refused) {
      const outcome = await embedChunksWithinBudget(chunks, policy, embedder, deps.embeddingCache);
      if (outcome.refused) {
        refused = outcome.refused;
        pending = outcome.pending;
      }
    } else if (embedder && refused) {
      // The budget already refused this job: reuse cached vectors, call nothing.
      const outcome = await embedChunksWithinBudget(chunks, policy, refusingEmbedder(embedder, refused), deps.embeddingCache);
      pending = outcome.pending;
    }
    for (const { snapshot, chunks: itemChunks } of group) {
      // A refusal degrades, it does not delete: the current revision is
      // written (without the vectors the budget refused) and stays retrievable
      // lexically; the item is deferred so its vectors are filled in later.
      if (itemChunks.some((c) => pending.has(c.id))) deferredIds.push(snapshot.itemId);
      try {
        let result: ChunkSyncResult = { indexed: 0, removed: 0, embedded: 0 };
        if (deps.search) result = await writeItemChunks(deps.search, snapshot, itemChunks, embedder, deps.configured);
        if (deps.vectorStore) result = await deps.vectorStore.writeItem(snapshot, itemChunks);
        if (deps.embeddingCache) {
          await deps.embeddingCache.prune(siteId, collection, snapshot.itemId, itemChunks.filter((c) => c.vectorVersion !== null).map((c) => c.id));
        }
        results.set(snapshot.itemId, result);
      } catch (err) {
        failure ??= err;
      }
      // Vectors are written; let them go before the next group is embedded.
      for (const chunk of itemChunks) delete chunk._vectors;
    }
  }
  if (failure) throw failure;
  return { results, deferred: refused && deferredIds.length > 0 ? { ids: deferredIds, error: refused } : null };
}

/** A refusal of one request that alone exceeds the daily budget (not a spent window or a 0 limit). */
function tooLargeForTheDay(err: EmbeddingQuotaError): boolean {
  return err.code === 'AI_EMBEDDING_BUDGET_EXCEEDED' && err.retryAfterSeconds === undefined && err.tooLarge === true;
}

/** An embedder that refuses every call: the cache still answers, the provider is never reached. */
function refusingEmbedder(embedder: ChunkEmbedder, refusal: EmbeddingQuotaError): ChunkEmbedder {
  return { ...embedder, embed: async () => { throw refusal; } };
}

/**
 * Bring an item's chunks in line with its current row. Safe to call any number
 * of times, in any order, for any job about the item. On a budget refusal the
 * current revision is written without the refused vectors, then the
 * {@link EmbeddingQuotaError} is thrown.
 */
export async function reconcileRetrievalItem(deps: RetrievalIndexerDeps, ref: ItemRef): Promise<ChunkSyncResult> {
  const { results, deferred } = await reconcileRetrievalItems(deps, ref.siteId, ref.collection, [ref.id]);
  if (deferred) throw deferred.error;
  return results.get(ref.id) ?? { indexed: 0, removed: 0, embedded: 0 };
}

/** Reconcile every live item of a collection, then drop chunks of items that are gone. */
export async function rebuildRetrievalIndex(
  deps: RetrievalIndexerDeps,
  siteId: string,
  collection: string,
  batchSize = 100,
): Promise<{ items: number; orphansRemoved: number; deferred: string[] }> {
  const meta = await readIndexableFields(deps.db, siteId, collection);
  if (!meta) return { items: 0, orphansRemoved: 0, deferred: [] };
  const live = new Set<string>();
  const deferred: string[] = [];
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
    for (const { id } of rows) live.add(id);
    // One batch per page: the page's new text is embedded in as few requests as possible.
    for (let at = 0; at < rows.length; at += MAX_RECONCILE_BATCH) {
      const page = rows.slice(at, at + MAX_RECONCILE_BATCH).map((r) => r.id);
      const result = await reconcileRetrievalItems(deps, siteId, collection, page);
      if (result.deferred) deferred.push(...result.deferred.ids);
    }
    after = rows[rows.length - 1]!.id;
  }
  if (!deps.search) return { items: live.size, orphansRemoved: 0, deferred };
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
  return { items: live.size, orphansRemoved: orphans.size, deferred };
}
