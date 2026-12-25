import { INTENT_CODES } from '../codes';
import type { CoreSourceDefinition, CoreSourceFinding } from './types';

/** Intents below their SLO, without a known health, or stopped by an error. */
export const intentsSource: CoreSourceDefinition = {
  id: 'intents',
  audience: 'site',
  codes: INTENT_CODES,
  ownConnection: true,
  collect: async ({ slo }) => {
    const { rows, summary, threshold, truncated } = await slo();
    const findings: CoreSourceFinding[] = [];
    // First: it must survive the limit on findings per source.
    if (truncated) {
      findings.push({
        code: 'CHECK_ERROR', severity: 'warning', check: 'intents.slo', data: { reason: 'truncated' },
        message: 'The site has more intents than are read, so some were not checked.',
      });
    }
    for (const row of rows) {
      if (row.status !== 'error') continue;
      findings.push({
        code: 'INTENT_IN_ERROR', severity: 'warning', check: 'intents.status', target: row.intentId,
        message: 'An intent stopped after an error and is no longer reconciled.', data: { intentId: row.intentId },
      });
    }
    // An intent that stopped does not get healthier by stopping.
    const breached = rows
      .flatMap((row) => (row.health !== null && row.health < threshold && (row.status === 'active' || row.status === 'error') ? [{ ...row, health: row.health }] : []))
      .sort((a, b) => a.health - b.health);
    for (const { intentId, health, open } of breached) {
      findings.push({
        code: 'INTENT_SLO_BREACHED', severity: 'warning', check: 'intents.slo', target: intentId,
        message: 'An intent is below its SLO threshold.', data: { intentId, health, threshold, open },
      });
    }
    if (summary.unknown > 0) {
      findings.push({
        code: 'INTENT_SLO_UNKNOWN', severity: 'info', check: 'intents.slo', data: { count: summary.unknown },
        message: 'The health of some active intents is unknown: nothing conclusive backs it.',
      });
    }
    if (summary.partial > 0) {
      findings.push({
        code: 'INTENT_SLO_PARTIAL', severity: 'info', check: 'intents.slo', data: { count: summary.partial },
        message: 'The health of some active intents covers only the drifts that could be judged.',
      });
    }
    return findings;
  },
};
