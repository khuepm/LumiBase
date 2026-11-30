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
 *  5. Output: the top `k`. Engine and reranker scores, candidate counts and
 *     window exhaustion are returned only to an unrestricted caller; a caller
 *     with a row or field restriction gets the visible items and nothing that
 *     counts what it cannot see (#738).
 */

import type { RetrievalDataClass } from '@lumibase/contracts/platform';
import type { Database } from '@lumibase/database';
import type { SearchProvider } from '@lumibase/runtime';
import {
  resolveEmbeddingProvider,
  resolveModelRoute,
  resolveRerankProvider,
  type AiCallScope,
} from './ai-provider-resolution';
import type { CompiledPermission } from './permission-service';
import {
  chunkText,
  embedderName,
  fieldText,
  filterString,
  readIndexableFields,
  retrievalIndexName,
  type IndexableField,
} from './retrieval-index';
import { QUERY_DATA_CLASS, fieldDataClasses, mayIndex, mayTransfer, type RetrievalPolicy } from './retrieval-policy';

export type RetrievalMode = 'lexical' | 'hybrid';

export interface RetrievalRequest {
  collection: string;
  query: string;
  /** Items to return. Default 3 (the content-assist sample size), max 50. */
  k?: number;
  /** `hybrid` falls back to `lexical` when no permitted query embedding exists. */
  mode?: RetrievalMode;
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
    degraded?: Array<'query-embedding-unavailable' | 'query-transfer-denied' | 'rerank-unavailable' | 'rerank-transfer-denied'>;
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

export interface RetrievalServiceDeps {
  db: Database;
  siteId: string;
  search: SearchProvider;
  items: RetrievalItemReader;
  permissions: RetrievalPermissionReader;
  policy: RetrievalPolicy;
  /** Model calls (query embedding, reranking). Absent: lexical only, no rerank. */
  ai?: AiCallScope;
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

function fieldRestricted(permission: CompiledPermission): boolean {
  return !(permission.fields.length === 1 && permission.fields[0] === '*');
}

function rowRestricted(permission: CompiledPermission): boolean {
  return !!permission.rule && Object.keys(permission.rule as Record<string, unknown>).length > 0;
}

/** Same reading of the whitelist as the items API: `*`, names, and `-name` exclusions. */
export function fieldReadable(permission: CompiledPermission, name: string): boolean {
  if (!fieldRestricted(permission)) return true;
  const excludes = permission.fields.filter((f) => f.startsWith('-')).map((f) => f.slice(1));
  if (excludes.includes(name)) return false;
  return permission.fields.includes('*') || permission.fields.includes(name);
}

interface ChunkHit {
  id: string;
  itemId: string;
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
    const filter = `field IN [${searchable.map((f) => filterString(f.name)).join(', ')}]`;
    let mode: RetrievalMode = 'lexical';
    let hybrid: { vector: number[]; embedder: string } | null = null;
    if (request.mode === 'hybrid') {
      hybrid = await this.queryVector(request.query, degraded);
      if (hybrid) mode = 'hybrid';
    }
    const result = await this.deps.search.search<ChunkHit>(
      retrievalIndexName(this.deps.siteId, request.collection),
      request.query,
      {
        filter,
        limit: window,
        attributesToRetrieve: ['id', 'itemId', 'field', 'position', 'revision'],
        showRankingScore: true,
        ...(hybrid
          ? { vector: hybrid.vector, hybrid: { embedder: hybrid.embedder, semanticRatio: this.deps.policy.semanticRatio } }
          : {}),
      },
    );

    // Best chunk per item, in engine order.
    const candidates: Candidate[] = [];
    const seen = new Set<string>();
    for (const hit of result.hits) {
      if (seen.has(hit.itemId)) continue;
      seen.add(hit.itemId);
      candidates.push({
        itemId: hit.itemId,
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

  private async queryVector(
    query: string,
    degraded: NonNullable<RetrievalResult['meta']['degraded']>,
  ): Promise<{ vector: number[]; embedder: string } | null> {
    if (!this.deps.ai) {
      degraded.push('query-embedding-unavailable');
      return null;
    }
    const route = await resolveModelRoute(this.deps.ai, 'query-embedding');
    if (!route) {
      degraded.push('query-embedding-unavailable');
      return null;
    }
    // B179: the query text leaves only with a transfer grant to this destination.
    if (!mayTransfer(this.deps.policy, [QUERY_DATA_CLASS], route.destinationId)) {
      degraded.push('query-transfer-denied');
      return null;
    }
    const provider = await resolveEmbeddingProvider(this.deps.ai, 'query-embedding');
    if (!provider) {
      degraded.push('query-embedding-unavailable');
      return null;
    }
    const [vector] = await provider.embed([query], { inputType: 'query' });
    return { vector: vector!, embedder: embedderName(provider.model, provider.dimensions) };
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
    if (!this.deps.ai) {
      degraded.push('rerank-unavailable');
      return null;
    }
    const route = await resolveModelRoute(this.deps.ai, 'reranking');
    if (!route) {
      degraded.push('rerank-unavailable');
      return null;
    }
    // B179 on the actual payload: the query and every candidate's text.
    const classes = [QUERY_DATA_CLASS, ...authorized.flatMap((a) => a.dataClasses)];
    if (!mayTransfer(this.deps.policy, [...new Set(classes)], route.destinationId)) {
      degraded.push('rerank-transfer-denied');
      return null;
    }
    const provider = await resolveRerankProvider(this.deps.ai);
    if (!provider) {
      degraded.push('rerank-unavailable');
      return null;
    }
    const results = await provider.rerank(query, authorized.map((a) => a.snippet));
    return results.map(({ index, score }) => ({
      ...authorized[index]!,
      candidate: { ...authorized[index]!.candidate, score },
    }));
  }
}
