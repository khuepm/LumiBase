/**
 * Reranking providers (ADR-016, R04).
 *
 * A reranker reorders candidates that retrieval already authorized. It never
 * selects candidates and never sees a row or field the principal may not read:
 * `RetrievalService` calls it only after live authorization and the B179
 * transfer check on the exact payload.
 *
 * Construction happens only in `ai-provider-resolution.ts`, which picks the
 * provider, model and credential for a call.
 */

import { voyageApiBase } from './embedding-service';

export interface RerankResult {
  /** Index into the `documents` passed to {@link RerankProvider.rerank}. */
  index: number;
  /** Provider relevance score. Never exposed to a restricted caller. */
  score: number;
}

export interface RerankProvider {
  readonly model: string;
  /** Billed tokens the provider reported for the last call, when it reports any. */
  readonly lastUsageTokens?: number;
  /** Results ordered by descending relevance, at most `topK`. */
  rerank(query: string, documents: string[], topK?: number): Promise<RerankResult[]>;
}

export interface RerankProviderEnv {
  /** `voyage` or `none` (default). */
  RERANK_PROVIDER?: string;
  RERANK_MODEL?: string;
  VOYAGE_API_KEY?: string;
  /** Same endpoint setting as embeddings (`voyageApiBase`). */
  VOYAGE_API_BASE_URL?: string;
}

export const VOYAGE_DEFAULT_RERANK_MODEL = 'rerank-3-lite';

export class VoyageRerankProvider implements RerankProvider {
  readonly model: string;
  /** Tokens reported by the last call, for usage reporting. */
  lastUsageTokens = 0;
  private readonly apiKey: string;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: { apiKey: string; model?: string; baseUrl?: string; fetchImpl?: typeof fetch }) {
    this.apiKey = opts.apiKey;
    this.baseUrl = voyageApiBase(opts.baseUrl);
    this.model = opts.model ?? VOYAGE_DEFAULT_RERANK_MODEL;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async rerank(query: string, documents: string[], topK?: number): Promise<RerankResult[]> {
    if (documents.length === 0) return [];
    const res = await this.fetchImpl(`${this.baseUrl}/rerank`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${this.apiKey}` },
      body: JSON.stringify({
        query,
        documents,
        model: this.model,
        ...(topK !== undefined ? { top_k: topK } : {}),
      }),
    });
    if (!res.ok) throw new Error(`Voyage Rerank API error ${res.status}`);
    const data = (await res.json()) as {
      data?: Array<{ index: number; relevance_score: number }>;
      usage?: { total_tokens?: number };
    };
    this.lastUsageTokens = Number(data?.usage?.total_tokens) || 0;
    if (!Array.isArray(data?.data)) throw new Error('RERANK_RESPONSE_INVALID: voyage returned no data');
    const seen = new Set<number>();
    const results: RerankResult[] = [];
    for (const row of data.data) {
      const index = Number(row?.index);
      const score = Number(row?.relevance_score);
      if (!Number.isInteger(index) || index < 0 || index >= documents.length || seen.has(index)
        || !Number.isFinite(score)) {
        throw new Error('RERANK_RESPONSE_INVALID: voyage returned an index outside the request');
      }
      seen.add(index);
      results.push({ index, score });
    }
    return results.sort((a, b) => b.score - a.score);
  }
}

/** A null provider means reranking is disabled. Explicit config never falls back. */
export function createRerankProvider(env: RerankProviderEnv): RerankProvider | null {
  const name = env.RERANK_PROVIDER?.trim();
  if (!name || name === 'none') return null;
  if (name === 'voyage') {
    if (!env.VOYAGE_API_KEY) throw new Error('Rerank configuration requires VOYAGE_API_KEY');
    return new VoyageRerankProvider({
      apiKey: env.VOYAGE_API_KEY,
      ...(env.VOYAGE_API_BASE_URL ? { baseUrl: env.VOYAGE_API_BASE_URL } : {}),
      ...(env.RERANK_MODEL ? { model: env.RERANK_MODEL } : {}),
    });
  }
  throw new Error('Unsupported rerank provider configuration');
}
