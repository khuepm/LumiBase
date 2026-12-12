import type { Database } from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';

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
 * Each sweep is isolated: one failing never stops the others, and failures
 * are logged with `formatSafeError`, never swallowed. Workers-only: never
 * import from serve.ts.
 */

export interface WorkerSweepDeps {
  db: Database;
  runtime: RuntimeContext;
  /** Worker bindings; sweeps that read deployment config (scanner URL, video provider) need them. */
  env?: Record<string, unknown>;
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
const contentScheduler: Sweep = async ({ db, runtime }) => {
  const { runSchedulerTick } = await import('./services/scheduler-worker');
  return runSchedulerTick({ db, queue: runtime.queue });
};

/** Reconciler goal dispatch: turns reconciler goals into agent runs. */
const goalDispatch: Sweep = async ({ db, runtime }) => {
  const { runGoalDispatchTick } = await import('./services/goal-dispatch-service');
  const summary = await runGoalDispatchTick({ db, queue: runtime.queue });
  if (summary.dispatched > 0 || summary.blocked > 0 || summary.completed > 0) {
    console.log('[goal-dispatch] pass', JSON.stringify(summary));
  }
  return summary;
};

/** Deployment status poller: syncs queued/building deployments from their provider. */
const deploymentPoll: Sweep = async ({ db, runtime }) => {
  const { sweepAllSites } = await import('./services/deployment/status-poller');
  return sweepAllSites({ db, keys: runtime.keys, queue: runtime.queue });
};

/**
 * Change Feed push delivery backstop. Webhook subscriptions only: extension
 * subscribers load their bundle with a dynamic `import()` the Workers runtime
 * does not allow, and a lane whose sender always fails is eventually marked
 * dead. With no `extension` sender the dispatcher skips those lanes untouched;
 * they stay Docker-only (B131).
 */
const cdcDispatch: Sweep = async ({ db, runtime }) => {
  const { runCdcDispatchSweep, CdcDispatcher, createWebhookEnvelopeSender, DrizzleDeliveryLog, DrizzleSubscriptionDispatchStore } =
    await import('./modules/cdc/change-feed/dispatcher');
  const { DrizzleCdcEventStore } = await import('./modules/cdc/change-feed/feed-reader');
  const { DrizzleRetentionStore, pruneChangeFeed, readRetentionDays } = await import('./modules/cdc/change-feed/retention');
  const subscriptions = new DrizzleSubscriptionDispatchStore(db);
  return runCdcDispatchSweep({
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
const vetoCommits: Sweep = async ({ db, runtime }) => {
  const { sweepDueVetoCommits } = await import('./services/veto-commit-worker');
  return sweepDueVetoCommits({ db, cache: runtime.cache, search: runtime.search, queue: runtime.queue });
};

/** Backend template installs whose post-commit effects a dead worker left owed (epic #900). */
const templateInstallEffects: Sweep = async ({ db, runtime }) => {
  const { reconcileBackendTemplateInstallations } = await import('./services/backend-templates/installer');
  return reconcileBackendTemplateInstallations({ db, cache: runtime.cache, edgeCache: runtime.edgeCache, queue: runtime.queue });
};

/**
 * Pending malware scans (#707, B222). Docker runs it every five minutes. On
 * Workers the scanner is the HTTP adapter (`MALWARE_SCAN_URL`; no clamd TCP);
 * overlap is safe because each verdict is written under the file's version.
 */
const malwareScanSweep: Sweep = async ({ db, runtime, env }) => {
  const { sweepPendingScans } = await import('./modules/malware-scan/sweeper');
  return sweepPendingScans({ db, storage: runtime.storage, clamd: runtime.clamd, env });
};

/**
 * Video pipeline backstop (#871). Docker runs it every five minutes. Overlap
 * is safe: every write is a compare-and-set on the asset's status + version.
 */
const videoSweep: Sweep = async ({ db, env }) => {
  const { sweepVideos } = await import('./modules/video/sweeper');
  return sweepVideos({ db, env });
};

/** Retention policies (Req 12.2). Docker runs it hourly at :17. */
const retention: Sweep = async ({ db, runtime }) => {
  const { sweepRetention } = await import('./services/scheduler-worker');
  return sweepRetention({ db, queue: runtime.queue });
};

/** Revision retention (#693). Docker runs it hourly at :23. */
const revisionRetention: Sweep = async ({ db }) => {
  const { sweepRevisionRetention } = await import('./services/revision-retention');
  return sweepRevisionRetention({ db });
};

/** Sweeps Docker runs every minute or faster. */
export const MINUTE_SWEEPS: Record<string, Sweep> = {
  'content-scheduler': contentScheduler,
  'goal-dispatch': goalDispatch,
  'deployment-poll': deploymentPoll,
  'cdc-dispatch': cdcDispatch,
};

/** Sweeps Docker runs every five minutes. */
export const FIVE_MINUTE_SWEEPS: Record<string, Sweep> = {
  'veto-sweep': vetoCommits,
  'video-sweep': videoSweep,
  'malware-scan-sweep': malwareScanSweep,
  'backend-template-effects-sweep': templateInstallEffects,
};

/** Expired resumable uploads (#704). Docker runs it hourly at :41. */
const uploadExpiry: Sweep = async ({ db, runtime }) => {
  const { sweepExpiredUploads } = await import('./services/files/tus/expiry');
  return sweepExpiredUploads({ db, storage: runtime.storage });
};

/**
 * Field co-editing retention (#854). Docker runs it hourly at :29. Overlap is
 * safe: each document is handled under its row lock and re-checked after it.
 */
const coeditRetention: Sweep = async ({ db }) => {
  const { sweepCoEditRetention } = await import('./services/coedit-retention');
  return sweepCoEditRetention({ db });
};

/**
 * Per-site account filters (#1183). Docker runs it hourly at :37. Overlap is
 * safe: one rebuild per site holds the lease, and adds are idempotent.
 */
const accountFilter: Sweep = async ({ db, runtime, env }) => {
  const { sweepAccountFilters } = await import('./modules/account-filter/sweep');
  return sweepAccountFilters({ db, runtime, env });
};

/** Sweeps Docker runs hourly. */
export const HOURLY_SWEEPS: Record<string, Sweep> = {
  'retention-sweep': retention,
  'revision-retention': revisionRetention,
  'upload-expiry': uploadExpiry,
  'coedit-retention': coeditRetention,
  'account-filter': accountFilter,
};

/** Runs every sweep in `sweeps` concurrently; resolves when all have settled. Never throws. */
export async function runWorkerSweeps(sweeps: Record<string, Sweep>, deps: WorkerSweepDeps): Promise<void> {
  await Promise.all(Object.entries(sweeps).map(([tag, sweep]) => guarded(tag, () => sweep(deps))));
}
