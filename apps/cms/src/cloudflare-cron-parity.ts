import type { Bindings } from './env';
import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import type { SiteWorkGate } from './platform/tenant-state';
import { forEachSiteDatabase } from './platform/database';
import type { SiteScope } from './platform/site-scope';

/**
 * Workers counterparts of the periodic sweeps `serve.ts` runs on `node-cron`
 * (B131).
 *
 * Docker/Node schedules these with a leader lock. Cloudflare Workers runs them
 * from the Cron Trigger (`cloudflare.ts` `scheduled`), with no leader lock, so
 * two invocations can overlap: the minute and five-minute triggers both fire
 * on the five-minute mark, and a slow pass can outlive its minute. Every sweep
 * called here is safe under overlap, by its own guard rather than by a lock:
 *
 * - `runSchedulerTick` (publish/unpublish, releases, schedule flows):
 *   conditional updates; schedule flows advance `next_run_at` conditionally (B132).
 * - `runGoalDispatchTick`: per-goal dispatch lease, a conditional UPDATE (#455).
 * - `sweepAllSites` (deployment status): guarded updates, idempotent.
 * - `runCdcDispatchSweep`: best-effort lane lock, at-least-once delivery by design.
 * - `sweepDueVetoCommits`: `pending → deciding` claim per approval (B131).
 * - `reconcileBackendTemplateInstallations`: idempotent effects, conditional
 *   `effects_completed_at` mark (epic #900 review).
 * - `sweepCoEditRetention`: each document under its row lock, re-checked (#854).
 * - `sweepAccountFilters`: per-site rebuild lease, idempotent adds (#1183).
 *
 * Cadence differs from Docker where Workers cannot match it: the shortest
 * Cron Trigger is one minute (Docker polls deployments and CDC every 30s), and
 * profiles without the minute trigger (staging) run these every five minutes.
 *
 * Per-site database (#1110): `runWorkerSweeps` runs each sweep once per
 * database (`forEachSiteDatabase`) with that database's sites as `scope`; with
 * no resolver registered that is one pass on `deps.db`, unscoped, as before.
 * The caller attaches the db (`attachSiteDatabases`) so the passes can route.
 *
 * Each sweep is isolated: one failing never stops the others, and failures
 * are logged with `formatSafeError`, never swallowed. Workers-only: never
 * import from serve.ts.
 */

export interface WorkerSweepDeps {
  db: Database;
  /** The control-plane database. Set by `perDatabase`; differs from `db` in the pass of a routed database (#1110). */
  systemDb?: Database;
  runtime: RuntimeContext;
  /** Worker bindings; sweeps that read deployment config (scanner URL, video provider) need them. */
  env?: Record<string, unknown>;
  /**
   * Tenant state gate (`platform/tenant-state.ts`) for the sweeps that work
   * for one site at a time; the same sweeps receive it on Docker (`serve.ts`).
   */
  tenantGate?: SiteWorkGate;
  /**
   * Sites this pass may touch (#1110). Set by `runWorkerSweeps`, one pass per
   * database; `undefined` (everything) when no database resolver is registered.
   */
  scope?: SiteScope;
}

type Sweep = (deps: WorkerSweepDeps) => Promise<unknown>;

async function guarded(tag: string, sweep: () => Promise<unknown>): Promise<void> {
  try {
    await sweep();
  } catch (err) {
    console.error(`[${tag}] failed`, formatSafeError(err));
  }
}

/** Content scheduler tick: scheduled publish/unpublish, releases and schedule flows. */
const contentScheduler: Sweep = async ({ db, runtime, scope, tenantGate }) => {
  const { runSchedulerTick } = await import('./services/scheduler-worker');
  return runSchedulerTick({ db, queue: runtime.queue, scope, tenantGate });
};

/** Reconciler goal dispatch: turns reconciler goals into agent runs. */
const goalDispatch: Sweep = async ({ db, runtime, scope, tenantGate }) => {
  const { runGoalDispatchTick } = await import('./services/goal-dispatch-service');
  const summary = await runGoalDispatchTick({ db, queue: runtime.queue, scope, tenantGate, runtime });
  if (summary.dispatched > 0 || summary.blocked > 0 || summary.completed > 0) {
    console.log('[goal-dispatch] pass', JSON.stringify(summary));
  }
  return summary;
};

/** Deployment status poller: syncs queued/building deployments from their provider. */
const deploymentPoll: Sweep = async ({ db, runtime, scope, tenantGate }) => {
  const { sweepAllSites } = await import('./services/deployment/status-poller');
  return sweepAllSites({ db, keys: runtime.keys, queue: runtime.queue, scope, tenantGate });
};

/**
 * Change Feed push delivery backstop. Webhook subscriptions only: extension
 * subscribers load their bundle with a dynamic `import()` the Workers runtime
 * does not allow, and a lane whose sender always fails is eventually marked
 * dead. With no `extension` sender the dispatcher skips those lanes untouched;
 * they stay Docker-only (B131).
 */
const cdcDispatch: Sweep = async ({ db, runtime, scope, tenantGate }) => {
  const { runCdcDispatchSweep, CdcDispatcher, createWebhookEnvelopeSender, DrizzleDeliveryLog, DrizzleSubscriptionDispatchStore } =
    await import('./modules/cdc/change-feed/dispatcher');
  const { DrizzleCdcEventStore } = await import('./modules/cdc/change-feed/feed-reader');
  const { DrizzleRetentionStore, pruneChangeFeed, readRetentionDays } = await import('./modules/cdc/change-feed/retention');
  const subscriptions = new DrizzleSubscriptionDispatchStore(db);
  return runCdcDispatchSweep({
    tenantGate,
    scope,
    subscriptions,
    prune: async (siteId) => {
      await pruneChangeFeed(
        { store: new DrizzleRetentionStore(db), retentionDays: await readRetentionDays(db, siteId) },
        siteId,
      );
    },
    buildDispatcher: () =>
      new CdcDispatcher({
        eventStore: new DrizzleCdcEventStore(db),
        subscriptions,
        deliveryLog: new DrizzleDeliveryLog(db),
        senders: { webhook: createWebhookEnvelopeSender(db) },
        cache: runtime.cache,
      }),
  });
};

/** Veto-window commits: commits every due staging the queue path did not. */
const vetoCommits: Sweep = async ({ db, runtime, scope, tenantGate }) => {
  const { sweepDueVetoCommits } = await import('./services/veto-commit-worker');
  return sweepDueVetoCommits({ db, cache: runtime.cache, search: runtime.search, queue: runtime.queue, scope, tenantGate });
};

/** Backend template installs whose post-commit effects a dead worker left owed (epic #900). */
const templateInstallEffects: Sweep = async ({ db, runtime, scope, tenantGate }) => {
  const { reconcileBackendTemplateInstallations } = await import('./services/backend-templates/installer');
  return reconcileBackendTemplateInstallations({
    db,
    cache: runtime.cache,
    edgeCache: runtime.edgeCache,
    queue: runtime.queue,
    scope,
    tenantGate,
  });
};

/**
 * Pending malware scans (#707, B222). Docker runs it every five minutes. On
 * Workers the scanner is the HTTP adapter (`MALWARE_SCAN_URL`; no clamd TCP);
 * overlap is safe because each verdict is written under the file's version.
 */
const malwareScanSweep: Sweep = async ({ db, runtime, env, scope }) => {
  const { sweepPendingScans } = await import('./modules/malware-scan/sweeper');
  return sweepPendingScans({ db, storage: runtime.storage, clamd: runtime.clamd, env, scope });
};

/**
 * Video pipeline backstop (#871). Docker runs it every five minutes. Overlap
 * is safe: every write is a compare-and-set on the asset's status + version.
 */
const videoSweep: Sweep = async ({ db, env, scope }) => {
  const { sweepVideos } = await import('./modules/video/sweeper');
  return sweepVideos({ db, env, scope });
};

/** Retention policies (Req 12.2). Docker runs it hourly at :17. */
const retention: Sweep = async ({ db, runtime, env, scope, tenantGate }) => {
  const { sweepRetention } = await import('./services/scheduler-worker');
  // The provider exists even without a host; only use it when one is configured.
  const search = env?.MEILISEARCH_HOST ? runtime.search : undefined;
  return sweepRetention({ db, queue: runtime.queue, ...(search ? { search } : {}), scope, tenantGate });
};

/** Revision retention (#693). Docker runs it hourly at :23. */
const revisionRetention: Sweep = async ({ db, scope, tenantGate }) => {
  const { sweepRevisionRetention } = await import('./services/revision-retention');
  return sweepRevisionRetention({ db, scope, tenantGate });
};

/**
 * Form submissions whose request could not finish routing, and due email
 * retries (#922). Docker runs it every minute. Overlap is safe: each row is
 * claimed with a lease.
 */
const formRouting: Sweep = async ({ db, systemDb, runtime, env, scope, tenantGate }) => {
  const { sweepFormRouting } = await import('./modules/forms/routing');
  const { EmailService } = await import('./services/email/email-service');
  const emailService = EmailService.fromEnv((env ?? {}) as unknown as Bindings);
  const { notifyHourlyLimit } = await import('./modules/forms/limits');
  const { notifyMailsPerDay } = await import('./modules/forms/notify-policy');
  return sweepFormRouting({
    tenantGate, db, systemDb, emailService, queue: runtime.queue, cache: runtime.cache, scope,
    rateLimiter: runtime.rateLimiter, notifyHourlyLimit: notifyHourlyLimit((env ?? {}) as unknown as Bindings),
    notifyMailsPerDay: notifyMailsPerDay(env),
  });
};

/** Sweeps Docker runs every minute or faster. */
export const MINUTE_SWEEPS: Record<string, Sweep> = {
  'content-scheduler': contentScheduler,
  'goal-dispatch': goalDispatch,
  'deployment-poll': deploymentPoll,
  'cdc-dispatch': cdcDispatch,
  'form-routing': formRouting,
};

/** Sweeps Docker runs every five minutes. */
export const FIVE_MINUTE_SWEEPS: Record<string, Sweep> = {
  'veto-sweep': vetoCommits,
  'video-sweep': videoSweep,
  'malware-scan-sweep': malwareScanSweep,
  'backend-template-effects-sweep': templateInstallEffects,
};

/** Expired resumable uploads (#704). Docker runs it hourly at :41. */
const uploadExpiry: Sweep = async ({ db, runtime, scope }) => {
  const { sweepExpiredUploads } = await import('./services/files/tus/expiry');
  return sweepExpiredUploads({ db, storage: runtime.storage, scope });
};

/**
 * Field co-editing retention (#854). Docker runs it hourly at :29. Overlap is
 * safe: each document is handled under its row lock and re-checked after it.
 */
const coeditRetention: Sweep = async ({ db, scope }) => {
  const { sweepCoEditRetention } = await import('./services/coedit-retention');
  return sweepCoEditRetention({ db, scope });
};

/**
 * Per-site account filters (#1183). Docker runs it hourly at :37. Overlap is
 * safe: one rebuild per site holds the lease, and adds are idempotent.
 */
const accountFilter: Sweep = async ({ db, runtime, env, scope }) => {
  const { sweepAccountFilters } = await import('./modules/account-filter/sweep');
  return sweepAccountFilters({ db, runtime, env, scope });
};

/** Runs a dead worker left `running` (B166). Docker runs it hourly at :51. */
const interruptedFlowRuns: Sweep = async ({ db, env, scope }) => {
  const { sweepInterruptedFlowRuns } = await import('./services/flow-run-service');
  return sweepInterruptedFlowRuns({ db, env: env as Record<string, string | undefined> | undefined, scope });
};

/** Sweeps Docker runs hourly. */
export const HOURLY_SWEEPS: Record<string, Sweep> = {
  'retention-sweep': retention,
  'revision-retention': revisionRetention,
  'upload-expiry': uploadExpiry,
  'coedit-retention': coeditRetention,
  'account-filter': accountFilter,
  'flow-run-sweep': interruptedFlowRuns,
};

/**
 * Runs every sweep in `sweeps` concurrently, each once per database (#1110);
 * resolves when all have settled. Never throws.
 */
export async function runWorkerSweeps(sweeps: Record<string, Sweep>, deps: WorkerSweepDeps): Promise<void> {
  await Promise.all(Object.entries(sweeps).map(([tag, sweep]) => guarded(tag, () => perDatabase(tag, sweep, deps))));
}

/** One sweep over every database `deps.db` routes to; one plain call without a resolver. */
export function perDatabase<T>(tag: string, sweep: (deps: WorkerSweepDeps) => Promise<T>, deps: WorkerSweepDeps): Promise<T[]> {
  return forEachSiteDatabase(deps.db, (pass) => sweep({ ...deps, systemDb: deps.systemDb ?? deps.db, db: pass.db, scope: pass.scope }), { tag });
}
