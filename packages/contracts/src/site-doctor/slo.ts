/**
 * SLO health of content intents, computed once for the server and Studio.
 *
 * Health is the share of an intent's conclusive drifts that are not open.
 * `unevaluated` drifts (semantic rules that could not be judged) are neither
 * healthy nor open: they stay out of the ratio and are counted separately, so
 * an outage never reads as a clean intent. Health is `null` (unknown), not
 * 100, when nothing conclusive backs it: every drift is `unevaluated`, or the
 * intent has semantic rules and no conclusive drift at all (a clean answer and
 * a pass that never ran both leave no row).
 */

export interface SloCounts {
  /** Drifts that are `open` or `assigned`. */
  readonly open: number;
  readonly unevaluated: number;
  /** Every drift, whatever its status. */
  readonly all: number;
}

export interface SloIntent {
  readonly id: string;
  readonly name: string;
  readonly collection: string;
  readonly status: string;
  readonly rules: readonly unknown[];
}

export interface SloRow {
  readonly intentId: string;
  readonly name: string;
  readonly collection: string;
  readonly status: string;
  readonly open: number;
  /** Conclusive drifts: all but the `unevaluated` ones. */
  readonly total: number;
  readonly unevaluated: number;
  /** Percent of conclusive drifts that are not open; `null` = unknown. */
  readonly health: number | null;
}

export interface SloSummary {
  /** Mean health of the active intents whose health is known. */
  readonly health: number | null;
  /** Active intents whose health is unknown. */
  readonly unknown: number;
  /** Active intents with a known health and some `unevaluated` drifts. */
  readonly partial: number;
}

export interface SloReport {
  readonly rows: readonly SloRow[];
  readonly summary: SloSummary;
  readonly threshold: number;
  /** The site has more intents than were read. */
  readonly truncated: boolean;
}

/** Whether an intent declares a semantic rule. */
export function hasSemanticRules(rules: readonly unknown[]): boolean {
  return rules.some(
    (rule) => typeof rule === 'object' && rule !== null && (rule as { type?: unknown }).type === 'semantic',
  );
}

export function sloRow(intent: SloIntent, counts: SloCounts): SloRow {
  const { open, unevaluated } = counts;
  const total = counts.all - unevaluated;
  const unknown = total === 0 && (unevaluated > 0 || hasSemanticRules(intent.rules));
  return {
    intentId: intent.id,
    name: intent.name,
    collection: intent.collection,
    status: intent.status,
    open,
    total,
    unevaluated,
    health: unknown ? null : total === 0 ? 100 : Math.round(((total - open) / total) * 100),
  };
}

export function sloSummary(rows: readonly Pick<SloRow, 'status' | 'health' | 'unevaluated'>[]): SloSummary {
  const active = rows.filter((row) => row.status === 'active');
  const known = active.flatMap((row) => (row.health === null ? [] : [row.health]));
  return {
    health: known.length === 0 ? null : Math.round(known.reduce((sum, health) => sum + health, 0) / known.length),
    unknown: active.length - known.length,
    partial: active.filter((row) => row.health !== null && row.unevaluated > 0).length,
  };
}
