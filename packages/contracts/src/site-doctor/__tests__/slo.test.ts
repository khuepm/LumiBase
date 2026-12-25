import { describe, expect, it } from 'vitest';
import { hasSemanticRules, sloRow, sloSummary, type SloCounts } from '../index';
import { SLO_VECTORS, SLO_VECTORS_SUMMARY, type SloVector } from '../slo.vectors';

const counts = ({ drifts }: SloVector): SloCounts => ({
  open: (drifts.open ?? 0) + (drifts.assigned ?? 0),
  unevaluated: drifts.unevaluated ?? 0,
  all: Object.values(drifts).reduce((sum, n) => sum + n, 0),
});
const row = (vector: SloVector) => sloRow({ id: 'i', name: vector.name, collection: 'posts', ...vector.intent }, counts(vector));

describe('SLO formula', () => {
  it.each(SLO_VECTORS)('$name', (vector) => {
    expect(row(vector)).toEqual({ intentId: 'i', name: vector.name, collection: 'posts', status: vector.intent.status, ...vector.expected });
  });

  it('summarizes active intents only and keeps unknown health out of the mean', () => {
    expect(sloSummary(SLO_VECTORS.map(row))).toEqual(SLO_VECTORS_SUMMARY);
    expect(sloSummary([])).toEqual({ health: null, unknown: 0, partial: 0 });
  });

  it('recognizes a semantic rule among malformed ones', () => {
    expect(hasSemanticRules([null, 'semantic', {}, { type: 'semantic' }])).toBe(true);
    expect(hasSemanticRules([null, 'semantic', {}])).toBe(false);
  });
});
