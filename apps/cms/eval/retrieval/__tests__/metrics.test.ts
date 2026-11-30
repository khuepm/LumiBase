import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { aggregate, ndcgAtK, recallAtK, reciprocalRankAtK, scoreQuery, type QueryCase } from '../metrics';

describe('retrieval metrics', () => {
  it('computes recall, reciprocal rank and nDCG at k', () => {
    expect(recallAtK(['x', 'a', 'b'], ['a', 'c'], 3)).toBe(0.5);
    expect(reciprocalRankAtK(['x', 'a', 'b'], ['a', 'c'], 3)).toBe(0.5);
    expect(reciprocalRankAtK(['x', 'y', 'z', 'a'], ['a'], 3)).toBe(0);
    expect(ndcgAtK(['a'], ['a'], 3)).toBe(1);
    expect(ndcgAtK(['x', 'a'], ['a'], 3)).toBeCloseTo(1 / Math.log2(3));
  });

  it('keeps no-answer, leakage and staleness apart from relevance', () => {
    const noAnswer: QueryCase = { id: 'N', category: 'no-answer', split: 'tuning', query: 'q', relevant: [], forbidden: ['b1'] };
    const stale: QueryCase = { id: 'S', category: 'stale', split: 'tuning', query: 'q', relevant: ['new'], stale: ['old'] };
    const scores = [scoreQuery(noAnswer, ['b1', 'x'], 3, 5), scoreQuery(stale, ['old', 'new'], 3, 9)];
    expect(scores[0]).toMatchObject({ recall: null, noAnswerReturned: 2, forbiddenReturned: ['b1'] });
    expect(scores[1]).toMatchObject({ recall: 1, reciprocalRank: 0.5, staleAboveCurrent: true });
    expect(aggregate(scores)).toMatchObject({ queries: 2, scored: 1, recall: 1, forbiddenReturned: 1, staleAboveCurrent: 1, p95LatencyMs: 9 });
  });
});

describe('R02 dataset and pre-registered criteria', () => {
  const dir = join(__dirname, '..');
  const dataset = JSON.parse(readFileSync(join(dir, 'dataset.v2.json'), 'utf8')) as {
    corpus: Array<{ key: string }>;
    queries: Array<QueryCase>;
    review: { status: string };
  };
  const criteria = JSON.parse(readFileSync(join(dir, 'criteria.v1.json'), 'utf8')) as { status: string; baseline: string };

  it('has the ADR-016 category mix and a tuning/held-out split', () => {
    const count = (c: string) => dataset.queries.filter((q) => q.category === c).length;
    expect(dataset.queries).toHaveLength(80);
    expect([count('keyword'), count('paraphrase'), count('bilingual'), count('multi-document'), count('no-answer'),
      count('stale-conflicting'), count('permission-trap')]).toEqual([15, 15, 10, 5, 10, 5, 20]);
    expect(new Set(dataset.queries.map((q) => q.split))).toEqual(new Set(['tuning', 'held-out']));
    expect(new Set(dataset.queries.map((q) => q.id)).size).toBe(80);
  });

  it('labels only corpus items', () => {
    const keys = new Set(dataset.corpus.map((c) => c.key));
    for (const q of dataset.queries) {
      for (const key of [...q.relevant, ...(q.forbidden ?? []), ...(q.stale ?? [])]) expect(keys.has(key), `${q.id} ${key}`).toBe(true);
    }
  });

  it('criteria were frozen against E1 before candidates ran', () => {
    expect(criteria).toMatchObject({ status: 'frozen-before-E2', baseline: 'E1' });
  });
});

describe('Gate A evaluator', async () => {
  const { evaluateGate, gateOutcome } = await import('../gate');
  const criteria = JSON.parse(readFileSync(join(__dirname, '..', 'criteria.v1.json'), 'utf8'));
  const overall = (recall: number, mrr: number, extra: Record<string, unknown> = {}) =>
    ({ recall, mrr, forbiddenReturned: 0, leaks: 0, p95LatencyMs: 100, ...extra });
  const report = (strategies: Record<string, unknown>, split = 'held-out', reviewStatus = 'reviewed') =>
    ({ dataset: 'x', reviewStatus, split, engine: 'meilisearch http://h', strategies } as never);

  it('passes E2.5 on gain, security, latency and cost, and applies the stop rule', () => {
    const r = report({
      E1: { overall: overall(0.3, 0.3), byCategory: {}, notes: [] },
      'E2.5': { overall: overall(0.45, 0.5), byCategory: {}, notes: [] },
      E2: { overall: overall(0.35, 0.4), byCategory: {}, notes: [] },
    });
    const { verdicts, refused } = evaluateGate(r, criteria, { 'E2.5': 0.1, E2: 0.2 }, 20);
    expect(verdicts.find((v) => v.candidate === 'E2.5')?.pass).toBe(true);
    expect(verdicts.find((v) => v.candidate === 'E2')?.reasons.join()).toContain('Recall@3 gain');
    expect(gateOutcome(verdicts, refused)).toMatch(/^PASS with E2\.5/);
  });

  it('a leak, a missing cost or a draft dataset blocks the gate', () => {
    const leaky = report({
      E1: { overall: overall(0.3, 0.3), byCategory: {}, notes: [] },
      'E2.5': { overall: overall(0.6, 0.6, { leaks: 1 }), byCategory: {}, notes: [] },
    });
    const { verdicts } = evaluateGate(leaky, criteria, {}, 20);
    expect(verdicts[0]!.reasons.join()).toMatch(/hidden data.*no measured cost/);
    const draft = evaluateGate(report({ E1: { overall: overall(0.3, 0.3), byCategory: {}, notes: [] } }, 'tuning', 'draft'), criteria, {}, null);
    expect(gateOutcome(draft.verdicts, draft.refused)).toMatch(/^REFUSED/);
  });
});
