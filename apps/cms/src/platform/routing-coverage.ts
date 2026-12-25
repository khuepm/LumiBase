/**
 * What the database resolver seam (#1110) routes, and what it deliberately
 * leaves on the default database, in one place.
 *
 * With a `database` seam registered:
 *  - the request path resolves each site's database (`withDb`, `scopedDbFor`
 *    after `prepareSiteDatabase`, `systemDbForSite`);
 *  - every queue consumer resolves the job's site (`jobDbFor`), on both
 *    runtimes — the audit-log consumer batches per database;
 *  - every cron task on both runtimes runs once per database with the sites
 *    that database serves (`forEachSiteDatabase` / `perDatabase`).
 *
 * What stays on the default database is the CONTROL PLANE below: identity,
 * organizations, memberships, roles, API keys and the site registry. The CMS
 * reads them before it knows (or to decide) which site a caller may act on,
 * so they cannot live per site. `database-routing.wiring.test.ts` pins these
 * lists against `serve.ts` and the Workers `scheduled` handler.
 *
 * Kept free of imports so the Workers entry can use it without pulling the
 * routing modules in.
 */

/**
 * Tables that are only ever read or written on the default database, through
 * `systemDbFor(c)` / `withSystemDb()` / `organizationScopedDbFor()` or a
 * control-plane cron task. A routed database needs copies of the rows its own
 * foreign keys reference (`lumibase_sites`, `lumibase_users` …); keeping those
 * copies in step is the deployment's job, not the CMS's.
 */
export const CONTROL_PLANE_TABLES: readonly string[] = Object.freeze([
  'lumibase_users',
  'lumibase_login_attempts',
  'lumibase_login_baselines',
  'lumibase_user_totp_credentials',
  'lumibase_organizations',
  'lumibase_organization_members',
  'lumibase_sites',
  'lumibase_user_sites',
  'lumibase_roles',
  'lumibase_policies',
  'lumibase_role_policies',
  'lumibase_api_keys',
  // The hostname → site registry: read to decide which site a request is for
  // (tenant middleware, hosted auth pages), so one copy for every site.
  'lumibase_site_domains',
]);

/**
 * Queue consumers that run every site on the default database. Empty since
 * the Docker-only consumers were routed (B248); kept so a new consumer has to
 * be classified (the wiring test requires every `register*Worker` call in
 * `serve.ts` to be on the routed list or here).
 */
export const UNROUTED_QUEUE_CONSUMERS: Readonly<Record<string, { file: string; why: string }>> = Object.freeze({});

/**
 * Docker cron tasks (`leaderLockedCallback` names in `serve.ts`). Each runs
 * its site work through `perDatabase` (B247). The Workers `scheduled` handler
 * runs the same sweeps through `cloudflare-cron-parity.ts` `perDatabase`.
 */
export const ROUTED_DOCKER_CRON_TASKS: readonly string[] = Object.freeze([
  'form-routing',
  'audit-rotation',
  'pageview-flush',
  'veto-sweep',
  'backend-template-effects-sweep',
  'approval-claim-sweep',
  'approval-expiry-sweep',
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
  'coedit-retention',
  'flow-run-sweep',
  'environment-fork-resume',
  'members-tick',
  'activitypub-tick',
  'account-filter',
]);

/** Docker cron tasks with no site work at all: they run on the default database only. */
export const CONTROL_PLANE_CRON_TASKS: readonly string[] = Object.freeze(['release-manifest-pull']);

/**
 * Cron work that runs on the default database only, on purpose: it touches
 * control-plane tables, or reports on the deployment rather than acting on a
 * site. Both runtimes run it inside the `audit-rotation` (hourly) slot.
 */
export const CONTROL_PLANE_CRON_WORK: Readonly<Record<string, string>> = Object.freeze({
  runScheduledTelemetry: 'anonymous usage report; counts the default database only',
  runScheduledReleasePull: 'pulls the release manifest, one per instance',
  runScheduledAnonymousCleanup: 'deletes expired guest accounts in lumibase_users (a control-plane table)',
});

export type RoutingCoverageRuntime = 'docker' | 'cloudflare';

/** The startup notice for one runtime. */
export function unroutedDatabasePathsMessage(runtime: RoutingCoverageRuntime): string {
  const lines = [
    `[lumibase-cms] database resolver registered (#1110) on ${runtime}: requests, queue jobs and cron sweeps ` +
      'run per site on the resolved database. These stay on the DEFAULT database for every site:',
    `  control-plane tables: ${CONTROL_PLANE_TABLES.join(', ')}`,
    `  control-plane cron work: ${Object.keys(CONTROL_PLANE_CRON_WORK).join(', ')}`,
  ];
  const consumers = Object.keys(UNROUTED_QUEUE_CONSUMERS);
  if (consumers.length > 0) lines.push(`  queue consumers: ${consumers.join(', ')}`);
  lines.push(
    '  A routed database must hold copies of the control-plane rows its foreign keys reference. ' +
      'See docs/en/architecture/platform-extension-points.md.',
  );
  return lines.join('\n');
}

/**
 * Log the startup notice when a database resolver is registered. Returns
 * whether it logged. `registered` is passed in (not read from the registry)
 * so this module stays import-free.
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
