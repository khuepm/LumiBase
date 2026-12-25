import type { SloRow, SloSummary } from './slo';

/** Golden vectors of the SLO formula, run by contracts, the CMS and Studio. */

export type DriftStatus = 'open' | 'assigned' | 'resolved' | 'stale' | 'unevaluated';

export interface SloVector {
  readonly name: string;
  readonly intent: { readonly status: string; readonly rules: readonly unknown[] };
  /** How many drifts of each status the intent has. */
  readonly drifts: Readonly<Partial<Record<DriftStatus, number>>>;
  readonly expected: Pick<SloRow, 'open' | 'total' | 'unevaluated' | 'health'>;
}

const REQUIRED = [{ type: 'required', field: 'title' }];
const SEMANTIC = [{ type: 'semantic', prompt: 'friendly' }];

export const SLO_VECTORS: readonly SloVector[] = [
  { name: 'no drift', intent: { status: 'active', rules: REQUIRED }, drifts: {}, expected: { open: 0, total: 0, unevaluated: 0, health: 100 } },
  { name: 'no drift, semantic rule', intent: { status: 'active', rules: SEMANTIC }, drifts: {}, expected: { open: 0, total: 0, unevaluated: 0, health: null } },
  { name: 'only unevaluated', intent: { status: 'active', rules: REQUIRED }, drifts: { unevaluated: 3 }, expected: { open: 0, total: 0, unevaluated: 3, health: null } },
  { name: 'open and assigned are both open', intent: { status: 'active', rules: REQUIRED }, drifts: { open: 1, assigned: 1, resolved: 2 }, expected: { open: 2, total: 4, unevaluated: 0, health: 50 } },
  { name: 'stale and resolved are not open', intent: { status: 'active', rules: REQUIRED }, drifts: { stale: 2, resolved: 3 }, expected: { open: 0, total: 5, unevaluated: 0, health: 100 } },
  { name: 'rounds to the nearest percent', intent: { status: 'active', rules: REQUIRED }, drifts: { open: 1, resolved: 2 }, expected: { open: 1, total: 3, unevaluated: 0, health: 67 } },
  { name: 'partly evaluated', intent: { status: 'active', rules: SEMANTIC }, drifts: { open: 1, resolved: 3, unevaluated: 2 }, expected: { open: 1, total: 4, unevaluated: 2, health: 75 } },
  { name: 'paused', intent: { status: 'paused', rules: REQUIRED }, drifts: { open: 5 }, expected: { open: 5, total: 5, unevaluated: 0, health: 0 } },
];

/** Over every vector: the known ones are 100, 50, 100, 67 and 75; the paused intent does not count. */
export const SLO_VECTORS_SUMMARY: SloSummary = { health: 78, unknown: 2, partial: 1 };
