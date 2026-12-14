/**
 * Gate A evaluator (ADR-016 decision 9, #1029 / #1033).
 *
 *   pnpm -F @lumibase/cms eval:retrieval:gate -- --report <held-out report.json> \
 *     [--cost E2=0.21 --cost E2.5=0.09] [--infra-usd-month 24]
 *
 * Applies the frozen `criteria.v1.json` to one runner report and prints, per
 * candidate, pass/fail with every reason. It refuses evidence that cannot
 * decide Gate A: a tuning or draft-dataset report, the in-memory engine, or the
 * hash embedder. Cost has no automatic source: pass the measured USD per 1,000
 * retrievals per candidate; a candidate without one cannot pass.
 *
 * The stop rule picks the first passing candidate in order E2.5, E2; with
 * neither, Gate A fails and R05 (E3–E6) runs against the same criteria.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

interface Overall {
  recall: number | null;
  mrr: number | null;
  forbiddenReturned: number;
  leaks?: number;
  p95LatencyMs: number | null;
}

interface Report {
  dataset: string;
  reviewStatus: string;
  split: string;
  engine: string;
  strategies: Record<string, { overall: Overall; byCategory: Record<string, Overall>; notes: string[] }>;
}

interface Criteria {
  baseline: string;
  relevance: { minRecallGainOverBaseline: number; maxMrrDropFromBaseline: number };
  latency: { p95MsLexical: number; p95MsHybrid: number; p95MsWithRerank: number };
  cost: { maxUsdPer1000Retrievals: number; maxUsdPerMonthPilotSearchInstance: number };
}

export interface CandidateVerdict {
  candidate: string;
  pass: boolean;
  reasons: string[];
}

const LATENCY_KIND: Record<string, 'lexical' | 'hybrid' | 'rerank'> = {
  E2: 'rerank', 'E2.5': 'hybrid', E3: 'hybrid', E4: 'hybrid', E5: 'hybrid', E6: 'rerank', E7: 'hybrid', E7v: 'hybrid',
};

/** Pure: the verdict for every candidate in the report. */
export function evaluateGate(
  report: Report,
  criteria: Criteria,
  costs: Record<string, number>,
  infraUsdPerMonth: number | null,
): { verdicts: CandidateVerdict[]; refused: string[] } {
  const refused: string[] = [];
  if (report.split !== 'held-out') refused.push(`split is "${report.split}", Gate A scores the held-out split`);
  if (report.reviewStatus !== 'reviewed') refused.push(`dataset review status is "${report.reviewStatus}"`);
  if (report.engine.startsWith('memory')) refused.push('in-memory engine is smoke only');
  const base = report.strategies[criteria.baseline];
  if (!base) refused.push(`baseline ${criteria.baseline} is missing from the report`);
  const verdicts: CandidateVerdict[] = [];
  for (const [candidate, result] of Object.entries(report.strategies)) {
    if (candidate === criteria.baseline || candidate === 'E0' || !base) continue;
    const reasons: string[] = [];
    const o = result.overall;
    if (result.notes.some((n) => n.startsWith('hash embedder'))) reasons.push('hash embedder: smoke run, not evidence');
    const gain = (o.recall ?? 0) - (base.overall.recall ?? 0);
    if (gain < criteria.relevance.minRecallGainOverBaseline) {
      reasons.push(`Recall@3 gain ${gain.toFixed(4)} < ${criteria.relevance.minRecallGainOverBaseline}`);
    }
    const mrrDrop = (base.overall.mrr ?? 0) - (o.mrr ?? 0);
    if (mrrDrop > criteria.relevance.maxMrrDropFromBaseline) reasons.push(`MRR@3 drop ${mrrDrop.toFixed(4)} > ${criteria.relevance.maxMrrDropFromBaseline}`);
    for (const [category, c] of Object.entries(result.byCategory)) {
      const b = base.byCategory[category];
      if (c.recall !== null && b?.recall != null && b.recall - c.recall > 0.1) {
        reasons.push(`category ${category} Recall@3 ${c.recall} is more than 0.10 below the baseline ${b.recall}`);
      }
    }
    if ((o.leaks ?? 0) > 0) reasons.push(`${o.leaks} result(s) changed by hidden data (paired-corpus control)`);
    if (result.notes.some((n) => n.includes('exposed to a restricted principal'))) reasons.push('score or diagnostics exposed to a restricted principal');
    const kind = LATENCY_KIND[candidate] ?? 'lexical';
    const budget = kind === 'rerank' ? criteria.latency.p95MsWithRerank
      : kind === 'hybrid' ? criteria.latency.p95MsHybrid : criteria.latency.p95MsLexical;
    if (o.p95LatencyMs === null || o.p95LatencyMs > budget) reasons.push(`p95 ${o.p95LatencyMs} ms > ${budget} ms`);
    const cost = costs[candidate];
    if (cost === undefined) reasons.push('no measured cost per 1,000 retrievals (--cost)');
    else if (cost > criteria.cost.maxUsdPer1000Retrievals) reasons.push(`cost ${cost} USD/1000 > ${criteria.cost.maxUsdPer1000Retrievals}`);
    if (infraUsdPerMonth === null) reasons.push('no pilot search instance cost (--infra-usd-month)');
    else if (infraUsdPerMonth > criteria.cost.maxUsdPerMonthPilotSearchInstance) reasons.push(`infra ${infraUsdPerMonth} USD/month > ${criteria.cost.maxUsdPerMonthPilotSearchInstance}`);
    verdicts.push({ candidate, pass: reasons.length === 0, reasons });
  }
  return { verdicts, refused };
}

/** The stop rule: first passing of E2.5 then E2; otherwise Gate A fails. */
export function gateOutcome(verdicts: CandidateVerdict[], refused: string[]): string {
  if (refused.length) return `REFUSED: ${refused.join('; ')}`;
  for (const name of ['E2.5', 'E2']) {
    if (verdicts.find((v) => v.candidate === name)?.pass) return `PASS with ${name} — record the choice and TCO in R06`;
  }
  return 'FAIL — run R05 (E3–E6 on pgvector) against the same criteria';
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const value = (name: string) => {
    const i = args.indexOf(`--${name}`);
    return i !== -1 ? args[i + 1] : undefined;
  };
  const reportPath = value('report');
  if (!reportPath) {
    console.error('usage: gate.ts --report <report.json> [--cost E2.5=0.09 ...] [--infra-usd-month 24]');
    process.exit(2);
  }
  const costs: Record<string, number> = {};
  args.forEach((a, i) => {
    if (a === '--cost') {
      const [name, usd] = (args[i + 1] ?? '').split('=');
      if (name && usd !== undefined) costs[name] = Number(usd);
    }
  });
  const infra = value('infra-usd-month');
  const criteria = JSON.parse(readFileSync(join(import.meta.dirname, 'criteria.v1.json'), 'utf8')) as Criteria;
  const report = JSON.parse(readFileSync(reportPath, 'utf8')) as Report;
  const { verdicts, refused } = evaluateGate(report, criteria, costs, infra === undefined ? null : Number(infra));
  for (const v of verdicts) console.log(`${v.candidate.padEnd(5)} ${v.pass ? 'PASS' : 'FAIL'}${v.reasons.length ? ` — ${v.reasons.join('; ')}` : ''}`);
  const outcome = gateOutcome(verdicts, refused);
  console.log(`Gate A: ${outcome}`);
  process.exit(outcome.startsWith('PASS') ? 0 : 1);
}
