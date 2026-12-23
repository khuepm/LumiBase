import { describe, expect, it } from 'vitest';
import { TM_FUZZY_CELL_BUDGET, bestMatch, newTmWorkBudget } from '../translation-memory';
import { fullScanBest, mutate, rng, tmEntries, uiStrings, type Mutation } from './tm-fuzzy-recall.fixture';

/**
 * Fuzzy recall of the bounded matcher against an unbounded full scan
 * (security hardening round 2, A-B1). The first bound compared only the 25
 * candidates closest in LENGTH: on 300 short UI strings, a query that was an
 * entry plus one word missed its entry 271 times in 300. Candidates are now
 * ranked by a cheap upper bound on similarity (character multiset), and edit
 * distance runs best-bound first until no remaining candidate can win, so
 * the result is the full scan's unless the cell budget runs out, which is
 * then reported as `limited`.
 */
const THRESHOLD = 75;

function measure(size: number, kind: Mutation) {
  const entries = tmEntries(uiStrings(size, size));
  const next = rng(size * 7 + (kind === 'typo' ? 1 : 0));
  const queries = Math.min(300, size);
  let eligible = 0;
  let found = 0;
  let limited = 0;
  let maxCells = 0;
  let maxComparisons = 0;
  for (let q = 0; q < queries; q++) {
    const query = mutate(entries[Math.floor(next() * entries.length)]!.sourceText, kind, next);
    const reference = fullScanBest(query, entries, THRESHOLD);
    if (reference < THRESHOLD) continue;
    eligible += 1;
    const budget = newTmWorkBudget();
    const hit = bestMatch(query, entries, THRESHOLD, budget);
    if (hit && hit.score === reference) found += 1;
    if (budget.limited) limited += 1;
    maxCells = Math.max(maxCells, budget.cellsUsed);
    maxComparisons = Math.max(maxComparisons, budget.comparisons);
  }
  return { size, kind, eligible, found, recall: eligible === 0 ? 1 : found / eligible, limited, maxCells, maxComparisons };
}

describe('fuzzy recall against a full scan (A-B1)', () => {
  for (const size of [100, 300, 1_000, 5_000]) {
    for (const kind of ['appended-word', 'typo'] as const) {
      it(`${size} entries, ${kind}: finds what a full scan finds, within the cell budget`, () => {
        const result = measure(size, kind);
        console.info(`[tm-recall] ${JSON.stringify(result)}`);
        expect(result.eligible).toBeGreaterThan(Math.min(300, size) * 0.6);
        expect(result.recall).toBe(1);
        expect(result.limited).toBe(0);
        // Work is counted, not timed: never past the hard budget.
        expect(result.maxCells).toBeLessThanOrEqual(TM_FUZZY_CELL_BUDGET);
        // The reference full scan dominates (up to 300 queries × 5,000 edit distances); allow slow CI runners.
      }, 60_000);
    }
  }
});
