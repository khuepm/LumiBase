import { Counter } from 'prom-client';
import { register } from '../routes/metrics';

/**
 * Unattended flow runs (event / schedule) the run cap (`flow-run-quota.ts`)
 * did not admit at once, by what happened to them. No site or flow label, to
 * keep cardinality bounded; the tenant sees its own in the flow's run history
 * (an aggregated `skipped` row per flow per hour).
 *   trigger  event | schedule
 *   outcome  deferred    re-enqueued with a delay to a later window
 *            skipped     could not run within the deferral bound; recorded
 *            unavailable run accounting was down; the queue retries the job
 */
export const flowRunRefusalsTotal = new Counter({
  name: 'lumibase_flow_run_refusals_total',
  help: 'Unattended flow runs not admitted at once by the run cap, by trigger and outcome (deferred, skipped, unavailable)',
  labelNames: ['trigger', 'outcome'] as const,
  registers: [register],
});
