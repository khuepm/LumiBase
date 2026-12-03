/**
 * What the database resolver seam (#1110) does NOT route yet, in one place.
 *
 * With a `database` seam registered, the request path and the queue consumers
 * that run on both runtimes resolve each site's database. The paths below do
 * not: they still run every site's statements on the default database. That
 * partial state must be loud, so each entrypoint logs it once at startup
 * (`warnUnroutedDatabasePaths`) and `database-routing.wiring.test.ts` pins
 * these lists against `serve.ts`.
 *
 * Backlog: B243 (cron sweeps), B244 (Docker-only consumers), B245 (system
 * and organization helpers). Kept free of imports so the Workers entry can
 * use it without pulling the routing modules in.
 */

/**
 * Docker-only queue consumers left on the default database (B244). Each
 * batches rows of many sites into one write or shares its deps with a sweep
 * that scans every site.
 */
export const UNROUTED_QUEUE_CONSUMERS: Readonly<Record<string, { file: string; why: string }>> = Object.freeze({
  registerAuditLogWorker: {
    file: 'modules/audit/worker.ts',
    why: 'one batcher flushes rows of many sites in a single insert',
  },
  registerCdcDispatchWorker: {
    file: 'modules/cdc/change-feed/dispatcher.ts',
    why: 'the dispatcher is built once over the default db; its backstop sweep scans every site',
  },
  registerVetoCommitWorker: {
    file: 'services/veto-commit-worker.ts',
    why: 'shares deps with sweepDueVetoCommits, which scans every site',
  },
  registerSchedulerWorker: { file: 'services/scheduler-worker.ts', why: 'the tick scans every site' },
  registerStatusPoller: {
    file: 'services/deployment/status-poller.ts',
    why: 'shares deps with sweepAllSites, which scans every site',
  },
});

/**
 * Docker cron tasks (`leaderLockedCallback` names in `serve.ts`), all on the
 * default database (B243). The Workers `scheduled` handler runs the same
 * sweeps and is not routed either.
 */
export const UNROUTED_DOCKER_CRON_TASKS: readonly string[] = Object.freeze([
  'audit-rotation',
  'pageview-flush',
  'veto-sweep',
  'backend-template-effects-sweep',
  'approval-claim-sweep',
  'agent-run-stale-sweep',
  'agent-question-sweep',
  'content-scheduler',
  'retention-sweep',
  'revision-retention',
  'video-sweep',
  'malware-scan-sweep',
  'upload-expiry',
  'import-resume',
  'locale-generation-resume',
  'goal-dispatch',
  'deployment-poll',
  'flow-schedule',
]);

export type RoutingCoverageRuntime = 'docker' | 'cloudflare';

/** The startup warning text for one runtime. */
export function unroutedDatabasePathsMessage(runtime: RoutingCoverageRuntime): string {
  const lines = [
    '[lumibase-cms] database resolver registered (#1110) — routing is PARTIAL. ' +
      'These paths still run every site on the DEFAULT database:',
  ];
  if (runtime === 'docker') {
    lines.push(`  queue consumers (B244): ${Object.keys(UNROUTED_QUEUE_CONSUMERS).join(', ')}`);
    lines.push(`  cron sweeps (B243): ${UNROUTED_DOCKER_CRON_TASKS.join(', ')}`);
  } else {
    lines.push('  cron sweeps (B243): every task of the Workers `scheduled` handler');
  }
  lines.push('  system/organization helpers (B245): withSystemDb, systemDbFor, organizationScopedDbFor');
  lines.push(
    '  Sites on another database get no audit rows, webhooks/CDC delivery, scheduled publishing or sweeps there. ' +
      'See docs/en/architecture/platform-extension-points.md.',
  );
  return lines.join('\n');
}

/**
 * Log the partial-routing warning when a database resolver is registered.
 * Returns whether it logged. `registered` is passed in (not read from the
 * registry) so this module stays import-free.
 */
export function warnUnroutedDatabasePaths(options: {
  registered: boolean;
  runtime: RoutingCoverageRuntime;
  logger?: Pick<Console, 'warn'>;
}): boolean {
  if (!options.registered) return false;
  (options.logger ?? console).warn(unroutedDatabasePathsMessage(options.runtime));
  return true;
}
