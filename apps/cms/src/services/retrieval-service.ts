/**
 * RetrievalService — governed retrieval orchestration (ADR-016, R03/R04).
 *
 * Owns: tenant scope, field pre-filtering, live authorization, revision
 * checks, candidate fusion and reranking order. Does not own provider choice
 * (`ai-provider-resolution.ts`) or the egress rules (`retrieval-policy.ts`);
 * it consults both before anything leaves the deployment.
 *
 * Order of operations, each step before the next:
 *
 *  1. Collection read permission, and the fields the caller may read that are
 *     still indexable under the site's current policy (a field reclassified
 *     since indexing drops out here, B181).
 *  2. Candidates from the chunk index, pre-filtered to those fields (decision
 *     8: anything that can be a pre-filter is one). Lexical, or hybrid when a
 *     query embedding is resolved *and* the query may be sent to it.
 *  3. Live authorization: candidate items are re-read through `ItemService`
 *     (tenant, row rule, field mask, decryption rules). A candidate that is
 *     gone, unreadable, at another version than its chunk, or whose field is
 *     masked is dropped. The returned text comes from that authorized row,
 *     never from the index.
 *  4. Optional reranking, only over authorized candidates and only when every
 *     one of them, and the query, may be sent to the reranker's destination.
 *     The call is charged to the site's rerank budget first (`rerank-quota.ts`);
 *     a refusal answers in engine order with `degraded: ['rerank-quota']`. At
 *     most {@link MAX_RERANK_DOCUMENTS} candidates are sent, the rest keep
 *     their engine order after the reranked head.
 *  5. Output: the top `k`. Engine and reranker scores, candidate counts and
 *     window exhaustion are returned only to an unrestricted caller; a caller
 *     with a row or field restriction gets the visible items and nothing that
 *     counts what it cannot see (#738).
 */

import type { RetrievalDataClass } from '@lumibase/contracts/platform';
import type { Database } from '@lumibase/database';
import type { SearchProvider } from '@lumibase/runtime';
import {
  resolveEmbedding,
  resolveRerank,
  type AiCallScope,
} from './ai-provider-resolution';
import { embeddingBudgetForJob, isEmbeddingQuotaError, withEmbeddingQuota } from './embedding-quota';
import { isRerankQuotaError, rerankBudgetFor, withRerankQuota } from './rerank-quota';
import { rerankFailureReason, type RerankProvider } from './rerank-service';
import { aiRerankFailuresTotal } from '../routes/metrics';
import type { EmbedOptions, EmbeddingProvider } from './embedding-service';
import type { CompiledPermission } from './permission-service';
import type { VectorCandidateQuery } from './retrieval-vector-store';
import {
  CHUNK_MAX_CHARS,
  chunkText,
  embedderName,
  fieldText,
  filterString,
  readIndexableFields,
  retrievalIndexName,
  type IndexableField,
} from './retrieval-index';
import { QUERY_DATA_CLASS, fieldDataClasses, mayIndex, mayTransfer, type RetrievalPolicy } from './retrieval-policy';

/** `vector`: semantic only (E3/E4); `hybrid`: lexical and semantic fused. */
export type RetrievalMode = 'lexical' | 'hybrid' | 'vector';

export interface RetrievalRequest {
  collection: string;
  query: string;
  /** Items to return. Default 3 (the content-assist sample size), max 50. */
  k?: number;
  /** `hybrid`/`vector` fall back to `lexical` when no permitted query embedding exists. */
  mode?: RetrievalMode;
  /** pgvector only: `false` forces an exact scan instead of the HNSW index (E3 vs E4). */
  ann?: boolean;
  rerank?: boolean;
}

export interface RetrievedItem {
  collection: string;
  id: string;
  /** The item as `ItemService` returns it to this caller. */
  item: Record<string, unknown>;
  /** Field the best matching chunk came from. */
  field: string;
  /** That chunk's text, re-derived from the authorized row. */
  snippet: string;
  /** Only for an unrestricted caller. */
  score?: number;
}

export interface RetrievalDiagnostics {
  /** Chunk hits the engine returned. */
  hits: number;
  /** Distinct candidate items before authorization. */
  candidates: number;
  /** Candidates dropped by live authorization or a version mismatch. */
  dropped: number;
  /** The candidate window was full and fewer than `k` items survived. */
  shortResult: boolean;
}

export interface RetrievalResult {
  items: RetrievedItem[];
  meta: {
    mode: RetrievalMode;
    reranked: boolean;
    /** Why a requested hybrid search or rerank did not happen. */
    degraded?: Array<'query-embedding-unavailable' | 'query-embedding-quota' | 'query-transfer-denied' | 'rerank-unavailable' | 'rerank-transfer-denied' | 'rerank-quota' | 'rerank-failed'>;
    /** Only for an unrestricted caller. */
    diagnostics?: RetrievalDiagnostics;
  };
}

/** The `ItemService` surface retrieval needs. */
export interface RetrievalItemReader {
  list(collection: string, params: Record<string, unknown>): Promise<{ data: unknown[] }>;
}

/** The `PermissionService` surface retrieval needs. */
export interface RetrievalPermissionReader {
  canAccess(collection: string, action: 'read'): Promise<CompiledPermission | null>;
}

/** pgvector candidate source (`retrieval-vector-store.ts`). */
export interface VectorCandidateSource {
  candidates(q: VectorCandidateQuery): Promise<Array<{ item: string; field: string; position: number; revision: number; score: number }>>;
}

export interface RetrievalServiceDeps {
  db: Database;
  siteId: string;
  /** Meilisearch chunk index; used unless `vectorStore` is set. */
  search?: SearchProvider;
  /** pgvector engine (R05); takes precedence over `search`. */
  vectorStore?: VectorCandidateSource;
  items: RetrievalItemReader;
  permissions: RetrievalPermissionReader;
  policy: RetrievalPolicy;
  /** Model calls (query embedding, reranking). Absent: lexical only, no rerank. */
  ai?: AiCallScope;
  /**
   * A query embedder already resolved by the caller (evaluation harness,
   * tests). The B179 transfer check still runs on its `destinationId`.
   * Production code passes `ai` instead.
   */
  queryEmbedding?: { destinationId: string; provider: Pick<EmbeddingProvider, 'embed' | 'model' | 'dimensions'> };
  /**
   * A reranker already resolved by the caller (evaluation harness, tests). The
   * B179 transfer check still runs on its `destinationId`, and the call is still
   * charged to the site's rerank budget through `ai` (no `ai`: refused, fail
   * closed) — unless `budget` is {@link UNBUDGETED_RERANKER}, which only the
   * evaluation harness passes. Production code passes `ai` alone
   * (`embedding-quota.wiring.test.ts` pins both).
   */
  reranker?: {
    destinationId: string;
    provider: Pick<RerankProvider, 'rerank' | 'model'>;
    budget?: typeof UNBUDGETED_RERANKER;
  };
  /** Candidate window as a multiple of `k`. */
  overFetch?: number;
  /** Field metadata loader; defaults to the site-scoped schema read. */
  loadFields?: (collection: string) => ReturnType<typeof readIndexableFields>;
}

export class RetrievalError extends Error {
  constructor(readonly code: 'FORBIDDEN' | 'NOT_FOUND', message: string) {
    super(message);
    this.name = 'RetrievalError';
  }
}

const MAX_K = 50;
const MAX_WINDOW = 200;
/** Candidates sent in one rerank call; the rest keep engine order after them. */
export const MAX_RERANK_DOCUMENTS = 100;
/** Characters of one candidate's text sent to the reranker (a chunk is already at most this). */
export const MAX_RERANK_DOCUMENT_CHARS = CHUNK_MAX_CHARS;
/** Characters (code points) of the query sent to the reranker (billed once per document). */
export const MAX_RERANK_QUERY_CHARS = 2_000;

/**
 * Marks a preset reranker as deliberately outside the site budget (the
 * evaluation harness has no quota accounting). Nothing else skips the budget:
 * passing a preset next to `ai` does not.
 */
export const UNBUDGETED_RERANKER: unique symbol = Symbol('lumibase.retrieval.unbudgeted-reranker');

/** At most `max` code points of `text`; never splits a surrogate pair. */
export function truncateCodePoints(text: string, max: number): string {
  if (text.length <= max) return text;
  let out = '';
  let count = 0;
  for (const ch of text) {
    if (count === max) break;
    out += ch;
    count += 1;
  }
  return out;
}

function fieldRestricted(permission: CompiledPermission): boolean {
  return !(permission.fields.length === 1 && permission.fields[0] === '*');
}

function rowRestricted(permission: CompiledPermission): boolean {
  return !!permission.rule && Object.keys(permission.rule as Record<string, unknown>).length > 0;
}

/**
 * The statuses a row rule restricts to, when the whole rule is exactly one
 * status condition (`{ status: { _eq } }` or `{ status: { _in } }`); `null`
 * otherwise. Any other rule is still enforced at hydration — post-filtering is
 * the fallback (decision 8), and the residual short-result signal applies.
 */
export function statusPrefilter(permission: CompiledPermission): string[] | null {
  const rule = permission.rule as Record<string, unknown> | null;
  if (!rule || Object.keys(rule).length !== 1 || !('status' in rule)) return null;
  const condition = rule.status as Record<string, unknown> | null;
  if (!condition || typeof condition !== 'object' || Object.keys(condition).length !== 1) return null;
  if (typeof condition._eq === 'string') return [condition._eq];
  if (Array.isArray(condition._in) && condition._in.every((v) => typeof v === 'string')) return condition._in as string[];
  return null;
}

/** Same reading of the whitelist as the items API: `*`, names, and `-name` exclusions. */
export function fieldReadable(permission: CompiledPermission, name: string): boolean {
  if (!fieldRestricted(permission)) return true;
  const excludes = permission.fields.filter((f) => f.startsWith('-')).map((f) => f.slice(1));
  if (excludes.includes(name)) return false;
  return permission.fields.includes('*') || permission.fields.includes(name);
}

interface QueryVector {
  vector: number[];
  /** Meilisearch embedder name. */
  embedder: string;
  /** `model@dimensions`, the chunk vector version it may be compared with. */
  version: string;
  dimensions: number;
}

interface ChunkHit {
  id: string;
  item: string;
  field: string;
  position: number;
  revision: number;
  _rankingScore?: number;
}

interface Candidate {
  itemId: string;
  field: string;
  position: number;
  revision: number;
  score?: number;
}

interface Authorized {
  candidate: Candidate;
  item: Record<string, unknown>;
  snippet: string;
  dataClasses: RetrievalDataClass[];
}

export class RetrievalService {
  constructor(private readonly deps: RetrievalServiceDeps) {}

  async retrieve(request: RetrievalRequest): Promise<RetrievalResult> {
    const k = Math.min(Math.max(Math.trunc(request.k ?? 3), 1), MAX_K);
    const permission = await this.deps.permissions.canAccess(request.collection, 'read');
    if (!permission) throw new RetrievalError('FORBIDDEN', `Action "read" on "${request.collection}" is not allowed.`);
    const restricted = fieldRestricted(permission) || rowRestricted(permission);
    const meta = this.deps.loadFields
      ? await this.deps.loadFields(request.collection)
      : await readIndexableFields(this.deps.db, this.deps.siteId, request.collection);
    if (!meta) throw new RetrievalError('NOT_FOUND', `Collection "${request.collection}" not found.`);

    const fieldsByName = new Map(meta.fields.map((f) => [f.name, f]));
    const searchable = meta.fields.filter((f) => fieldReadable(permission, f.name)
      && mayIndex(this.deps.policy, fieldDataClasses(f)));
    const degraded: NonNullable<RetrievalResult['meta']['degraded']> = [];
    const empty = (mode: RetrievalMode): RetrievalResult => ({
      items: [],
      meta: {
        mode,
        reranked: false,
        ...(degraded.length ? { degraded } : {}),
        ...(restricted ? {} : { diagnostics: { hits: 0, candidates: 0, dropped: 0, shortResult: false } }),
      },
    });
    if (searchable.length === 0 || !request.query.trim()) return empty('lexical');

    // 2. Candidates, pre-filtered to readable, indexable fields.
    const window = Math.min(k * (this.deps.overFetch ?? 5), MAX_WINDOW);
    // Decision 8: a row rule the engine can express is a pre-filter, not a post-filter.
    const statuses = statusPrefilter(permission);
    const filter = `field IN [${searchable.map((f) => filterString(f.name)).join(', ')}]`
      + (statuses ? ` AND status IN [${statuses.map(filterString).join(', ')}]` : '');
    let mode: RetrievalMode = 'lexical';
    let hybrid: QueryVector | null = null;
    if (request.mode === 'hybrid' || request.mode === 'vector') {
      hybrid = await this.queryVector(request.query, degraded);
      if (hybrid) mode = request.mode;
    }
    const result = await this.candidateHits(request, filter, searchable.map((f) => f.name), statuses, window, mode, hybrid);

    // Best chunk per item, in engine order.
    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    for (const hit of result.hits) {
      if (seen.has(hit.item)) continue;
      seen.add(hit.item);
      candidates.push({
        itemId: hit.item,
        field: hit.field,
        position: Number(hit.position) || 0,
        revision: Number(hit.revision),
        ...(typeof hit._rankingScore === 'number' ? { score: hit._rankingScore } : {}),
      });
    }
    if (candidates.length === 0) return empty(mode);

    // 3. Live authorization and revision check, against PostgreSQL.
    const authorized = await this.authorize(request.collection, candidates, permission, fieldsByName);

    // 4. Optional rerank over authorized candidates only.
    let ordered = authorized;
    let reranked = false;
    if (request.rerank && authorized.length > 1) {
      const outcome = await this.rerank(request.query, authorized, degraded);
      if (outcome) {
        ordered = outcome;
        reranked = true;
      }
    }

    const top = ordered.slice(0, k);
    return {
      items: top.map(({ candidate, item, snippet }) => ({
        collection: request.collection,
        id: candidate.itemId,
        item,
        field: candidate.field,
        snippet,
        ...(!restricted && candidate.score !== undefined ? { score: candidate.score } : {}),
      })),
      meta: {
        mode,
        reranked,
        ...(degraded.length ? { degraded } : {}),
        ...(restricted
          ? {}
          : {
            diagnostics: {
              hits: result.hits.length,
              candidates: candidates.length,
              dropped: candidates.length - authorized.length,
              shortResult: top.length < k && result.hits.length >= window,
            },
          }),
      },
    };
  }

  /** Chunk hits from the configured engine, in rank order. */
  private async candidateHits(
    request: RetrievalRequest,
    filter: string,
    fields: string[],
    statuses: string[] | null,
    window: number,
    mode: RetrievalMode,
    vector: QueryVector | null,
  ): Promise<{ hits: ChunkHit[] }> {
    if (this.deps.vectorStore) {
      const rows = await this.deps.vectorStore.candidates({
        siteId: this.deps.siteId,
        collection: request.collection,
        fields,
        statuses,
        limit: window,
        query: request.query,
        vector: vector ? { values: vector.vector, version: vector.version, dimensions: vector.dimensions } : null,
        mode: mode === 'hybrid' ? 'hybrid' : mode === 'vector' ? (request.ann === false ? 'exact' : 'hnsw') : 'lexical',
      });
      return { hits: rows.map((r) => ({ id: '', item: r.item, field: r.field, position: r.position, revision: r.revision, _rankingScore: r.score })) };
    }
    if (!this.deps.search) throw new Error('RetrievalService needs a search provider or a vector store.');
    return this.deps.search.search<ChunkHit>(
      retrievalIndexName(this.deps.siteId, request.collection),
      mode === 'vector' ? '' : request.query,
      {
        filter,
        limit: window,
        attributesToRetrieve: ['id', 'item', 'field', 'position', 'revision'],
        showRankingScore: true,
        ...(vector
          ? {
            vector: vector.vector,
            hybrid: { embedder: vector.embedder, semanticRatio: mode === 'vector' ? 1 : this.deps.policy.semanticRatio },
          }
          : {}),
      },
    );
  }

  private async queryVector(
    query: string,
    degraded: NonNullable<RetrievalResult['meta']['degraded']>,
  ): Promise<QueryVector | null> {
    const preset = this.deps.queryEmbedding;
    if (!this.deps.ai && !preset) {
      degraded.push('query-embedding-unavailable');
      return null;
    }
    // One resolution: the destination checked below is the one that sends.
    const resolved = preset
      ? { route: { destinationId: preset.destinationId }, provider: preset.provider }
      : await resolveEmbedding(this.deps.ai!, 'query-embedding');
    if (!resolved) {
      degraded.push('query-embedding-unavailable');
      return null;
    }
    const { route, provider } = resolved;
    // B179: the query text leaves only with a transfer grant to this destination.
    if (!mayTransfer(this.deps.policy, [QUERY_DATA_CLASS], route.destinationId)) {
      degraded.push('query-transfer-denied');
      return null;
    }
    // Charged to the site's embedding budget before the provider is called.
    // A refusal (or unavailable accounting) answers lexically: no call is made.
    const budgeted = this.deps.ai && !preset
      ? withEmbeddingQuota({
          model: provider.model,
          dimensions: provider.dimensions,
          embed: (texts: string[], options?: EmbedOptions) => provider.embed(texts, options),
          reportedUsageTokens: () => ('lastUsageTokens' in provider ? provider.lastUsageTokens : undefined),
        }, embeddingBudgetForJob({
          db: this.deps.db,
          siteId: this.deps.siteId,
          cache: this.deps.ai.ctx.runtime?.cache,
          env: this.deps.ai.env,
          operation: 'query-embedding',
        }))
      : provider;
    let vector: number[] | undefined;
    try {
      [vector] = await budgeted.embed([query], { inputType: 'query' });
    } catch (err) {
      if (!isEmbeddingQuotaError(err)) throw err;
      degraded.push('query-embedding-quota');
      return null;
    }
    return {
      vector: vector!,
      embedder: embedderName(provider.model, provider.dimensions),
      version: `${provider.model}@${provider.dimensions}`,
      dimensions: provider.dimensions,
    };
  }

  private async authorize(
    collection: string,
    candidates: Candidate[],
    permission: CompiledPermission,
    fieldsByName: Map<string, IndexableField>,
  ): Promise<Authorized[]> {
    const listed = await this.deps.items.list(collection, {
      filter: { id: { _in: candidates.map((c) => c.itemId) } },
      limit: candidates.length,
      withTotal: false,
    });
    const rows = new Map<string, Record<string, unknown>>();
    for (const raw of listed.data ?? []) {
      const row = raw as Record<string, unknown>;
      if (typeof row.id === 'string') rows.set(row.id, row);
    }
    const out: Authorized[] = [];
    for (const candidate of candidates) {
      const row = rows.get(candidate.itemId);
      if (!row) continue; // gone, soft-deleted, or outside the row rule
      if (Number(row.version) !== candidate.revision) continue; // the index has not caught up
      if (!fieldReadable(permission, candidate.field)) continue;
      const data = (row.data ?? {}) as Record<string, unknown>;
      const text = fieldText(data[candidate.field]);
      if (text === null) continue; // masked, emptied or not text for this caller
      const snippet = chunkText(text)[candidate.position];
      if (snippet === undefined) continue;
      const field = fieldsByName.get(candidate.field);
      out.push({ candidate, item: row, snippet, dataClasses: field ? fieldDataClasses(field) : ['unclassified'] });
    }
    return out;
  }

  private async rerank(
    query: string,
    authorized: Authorized[],
    degraded: NonNullable<RetrievalResult['meta']['degraded']>,
  ): Promise<Authorized[] | null> {
    const preset = this.deps.reranker;
    if (!this.deps.ai && !preset) {
      degraded.push('rerank-unavailable');
      return null;
    }
    // One resolution: the destination checked below is the one that sends.
    const resolved = preset
      ? { route: { destinationId: preset.destinationId }, provider: preset.provider }
      : await resolveRerank(this.deps.ai!);
    if (!resolved) {
      degraded.push('rerank-unavailable');
      return null;
    }
    const { route, provider } = resolved;
    // Bounded payload: what is billed (query × documents + documents) has a ceiling.
    const head = authorized.slice(0, MAX_RERANK_DOCUMENTS);
    const tail = authorized.slice(MAX_RERANK_DOCUMENTS);
    // B179 on the actual payload: the query and every candidate's text sent.
    const classes = [QUERY_DATA_CLASS, ...head.flatMap((a) => a.dataClasses)];
    if (!mayTransfer(this.deps.policy, [...new Set(classes)], route.destinationId)) {
      degraded.push('rerank-transfer-denied');
      return null;
    }
    // Charged to the site's rerank budget before the provider is called. A
    // refusal (or unavailable accounting) keeps the engine order: no call is made.
    // Only the explicit marker skips the budget — not the mere presence of a preset.
    const budgeted = preset?.budget === UNBUDGETED_RERANKER
      ? provider
      : withRerankQuota({
          rerank: (q: string, documents: string[], topK?: number) => provider.rerank(q, documents, topK),
          reportedUsageTokens: () => ('lastUsageTokens' in provider ? provider.lastUsageTokens : undefined),
        }, rerankBudgetFor({
          db: this.deps.db,
          siteId: this.deps.siteId,
          cache: this.deps.ai?.ctx.runtime?.cache,
          env: this.deps.ai?.env,
        }));
    let results: Awaited<ReturnType<RerankProvider['rerank']>>;
    try {
      results = await budgeted.rerank(
        truncateCodePoints(query, MAX_RERANK_QUERY_CHARS),
        head.map((a) => truncateCodePoints(a.snippet, MAX_RERANK_DOCUMENT_CHARS)),
      );
    } catch (err) {
      if (isRerankQuotaError(err)) {
        degraded.push('rerank-quota');
        return null;
      }
      // A failed provider call (the charge is kept: it may have been billed)
      // costs the ordering, not the answer: engine order, reported. The cause
      // is logged and counted, so a revoked key is told apart from an outage.
      const reason = rerankFailureReason(err);
      aiRerankFailuresTotal.inc({ reason });
      const detail = err instanceof Error ? `${err.name}: ${err.message}` : 'unknown error';
      console.warn(`[retrieval] rerank failed (${reason}); answering in engine order: ${detail.slice(0, 300)}`);
      degraded.push('rerank-failed');
      return null;
    }
    const reranked = results.map(({ index, score }) => ({
      ...head[index]!,
      candidate: { ...head[index]!.candidate, score },
    }));
    // A provider that returned fewer than it was sent: the rest keep engine order.
    const returned = new Set(results.map((r) => r.index));
    return [...reranked, ...head.filter((_, i) => !returned.has(i)), ...tail];
  }
}
