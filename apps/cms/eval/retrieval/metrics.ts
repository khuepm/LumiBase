/**
 * Retrieval metrics for the R02 suite (ADR-016 decision 9). Pure functions.
 */

export interface QueryCase {
  id: string;
  category: string;
  split: 'tuning' | 'held-out';
  query: string;
  relevant: string[];
  /** Items the principal must never see for this query. */
  forbidden?: string[];
  /** Superseded items; ranking one above a current answer is tracked. */
  stale?: string[];
}

export interface QueryScore {
  id: string;
  category: string;
  retrieved: string[];
  /** null when the query has no permitted relevant item. */
  recall: number | null;
  reciprocalRank: number | null;
  ndcg: number | null;
  /** Items returned for a query that has no permitted relevant item. */
  noAnswerReturned: number;
  forbiddenReturned: string[];
  staleAboveCurrent: boolean;
  latencyMs: number;
}

export function recallAtK(retrieved: string[], relevant: string[], k: number): number {
  const top = new Set(retrieved.slice(0, k));
  return relevant.filter((r) => top.has(r)).length / relevant.length;
}

export function reciprocalRankAtK(retrieved: string[], relevant: string[], k: number): number {
  const index = retrieved.slice(0, k).findIndex((r) => relevant.includes(r));
  return index === -1 ? 0 : 1 / (index + 1);
}

export function ndcgAtK(retrieved: string[], relevant: string[], k: number): number {
  const dcg = retrieved.slice(0, k).reduce((sum, id, i) => sum + (relevant.includes(id) ? 1 / Math.log2(i + 2) : 0), 0);
  const ideal = Array.from({ length: Math.min(k, relevant.length) }, (_, i) => 1 / Math.log2(i + 2)).reduce((a, b) => a + b, 0);
  return ideal === 0 ? 0 : dcg / ideal;
}

export function scoreQuery(q: QueryCase, retrieved: string[], k: number, latencyMs: number): QueryScore {
  const hasRelevant = q.relevant.length > 0;
  const firstCurrent = retrieved.findIndex((r) => q.relevant.includes(r));
  const firstStale = retrieved.findIndex((r) => (q.stale ?? []).includes(r));
  return {
    id: q.id,
    category: q.category,
    retrieved,
    recall: hasRelevant ? recallAtK(retrieved, q.relevant, k) : null,
    reciprocalRank: hasRelevant ? reciprocalRankAtK(retrieved, q.relevant, k) : null,
    ndcg: hasRelevant ? ndcgAtK(retrieved, q.relevant, k) : null,
    noAnswerReturned: hasRelevant ? 0 : retrieved.length,
    forbiddenReturned: retrieved.filter((r) => (q.forbidden ?? []).includes(r)),
    staleAboveCurrent: firstStale !== -1 && (firstCurrent === -1 || firstStale < firstCurrent),
    latencyMs,
  };
}

function mean(values: number[]): number | null {
  return values.length === 0 ? null : values.reduce((a, b) => a + b, 0) / values.length;
}

export function percentile(values: number[], p: number): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

export interface Aggregate {
  queries: number;
  scored: number;
  recall: number | null;
  mrr: number | null;
  ndcg: number | null;
  noAnswerReturned: number;
  forbiddenReturned: number;
  staleAboveCurrent: number;
  p95LatencyMs: number | null;
}

export function aggregate(scores: QueryScore[]): Aggregate {
  const scored = scores.filter((s) => s.recall !== null);
  const round = (v: number | null) => (v === null ? null : Math.round(v * 10_000) / 10_000);
  return {
    queries: scores.length,
    scored: scored.length,
    recall: round(mean(scored.map((s) => s.recall!))),
    mrr: round(mean(scored.map((s) => s.reciprocalRank!))),
    ndcg: round(mean(scored.map((s) => s.ndcg!))),
    noAnswerReturned: scores.reduce((n, s) => n + s.noAnswerReturned, 0),
    forbiddenReturned: scores.reduce((n, s) => n + s.forbiddenReturned.length, 0),
    staleAboveCurrent: scores.filter((s) => s.staleAboveCurrent).length,
    p95LatencyMs: percentile(scores.map((s) => s.latencyMs), 95),
  };
}

export function byCategory(scores: QueryScore[]): Record<string, Aggregate> {
  const groups = new Map<string, QueryScore[]>();
  for (const s of scores) groups.set(s.category, [...(groups.get(s.category) ?? []), s]);
  return Object.fromEntries([...groups].sort().map(([category, group]) => [category, aggregate(group)]));
}
