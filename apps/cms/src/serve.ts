import { serve } from '@hono/node-server';
import type { Server as HttpServer } from 'node:http';
// Node-only entry: `@lumibase/runtime/node` carries `createRuntime` (which
// branches between adapters) and the ioredis-backed leader lock, and
// `@lumibase/runtime/docker` the Docker adapters. Neither is exported from the
// package root, because doing so put them in the Cloudflare Worker bundle and
// broke Worker startup — see the note atop `packages/runtime/src/index.ts`.
import { createRuntime, leaderLockedCallback } from '@lumibase/runtime/node';
import { getSharedRealtimeHub } from '@lumibase/runtime/docker';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import { schema, type Database } from '@lumibase/database';
import cron, { type ScheduledTask } from 'node-cron';
import { loadSecretFiles, validateProductionConfig } from './config/production';
import { runScheduledRotation } from './modules/audit/scheduled';
import { runScheduledRefreshTokenPrune } from './services/auth/refresh-token';
import { runScheduledReviewRunPurge } from './services/review-run-retention';
import { bootstrapNodeObservability } from './observability/node';
import { formatSafeError } from '@lumibase/contracts/utils';
import { createPressureLimiter } from './pressure-limiter';
import { startWorkerHealthServer } from './worker-health';
import { setRuntimeFactory } from './middleware/runtime';
import { mountStudio } from './serve-studio';
import { runSetupTokenStartup } from './modules/setup/startup';
import { assertDbRlsStartup } from './config/db-rls-startup';
import type { Bindings } from './env';
import { nodeAutostartEnabled } from './node-autostart';
import type { NodeBackgroundDatabase } from './node-background';
import type { AuditQueueJob } from './modules/audit/worker';

type ProcessRole = 'web' | 'worker' | 'all';

function parseProcessRole(): ProcessRole {
  const raw = (process.env.LUMIBASE_PROCESS_ROLE || 'all').toLowerCase();
  if (raw === 'web' || raw === 'worker' || raw === 'all') {
    return raw;
  }
  console.warn(
    `[lumibase-cms] Invalid LUMIBASE_PROCESS_ROLE="${raw}" — expected web|worker|all; defaulting to "all"`,
  );
  return 'all';
}

async function main() {
  loadSecretFiles();
  validateProductionConfig();

  // Bootstrap Node observability before importing the Hono app so optional
  // OpenTelemetry auto-instrumentations can patch supported modules early.
  const observability = await bootstrapNodeObservability(process.env);
  const { default: app } = await import('./index');

  const role = parseProcessRole();
  const runHttp = role === 'web' || role === 'all';
  const runWorkers = role === 'worker' || role === 'all';
  const redisUrl = process.env.REDIS_URL;
  const lockOpts = { redisUrl };

  const port = parseInt(process.env.PORT || '1989', 10);
  const workerHealthPort = parseInt(
    process.env.LUMIBASE_WORKER_HEALTH_PORT || String(port === 1989 ? 1988 : port + 1),
    10,
  );
  const runtime = createRuntime(process.env as unknown as Record<string, unknown>);
  const pressureLimiter = createPressureLimiter(process.env as Record<string, string | undefined>);

  let server: ReturnType<typeof serve> | undefined;
  let workerHealthServer: HttpServer | undefined;

  // Hand the runtime we just built to `withRuntime` (registered inside
  // `./index`) instead of injecting it with a second middleware. The old
  // approach layered an override *after* `withRuntime` had already constructed
  // its own Docker runtime, so every process ended up with two — two Redis
  // connections, two pg pools — and discarded one on the first request.
  setRuntimeFactory(() => runtime);
  // ── Request-path RLS scope (B130) ───────────────────────────────────────
  //
  // Validates LUMIBASE_DB_RLS for every process role. With `enforce` it
  // requires DATABASE_SYSTEM_URL on a BYPASSRLS role and fails the start
  // otherwise: workers and cron below run on that system connection.
  await assertDbRlsStartup({ rawMode: process.env.LUMIBASE_DB_RLS, database: runtime.database });


  if (runHttp) {
    // ── Setup token (admin-setup-wizard Req 2.6; #470) ─────────────────────
    //
    // With LUMIBASE_REQUIRE_SETUP_TOKEN on, `/setup/complete` demands a token,
    // and this is the only place one is minted and printed. It must finish
    // before `serve()` so no setup request can reach a process that has not
    // issued its token yet. Only HTTP processes run it: they serve `/setup`,
    // and a worker-only process printing the token would put it in logs the
    // operator is not reading. A DB failure here fails the start on purpose —
    // see `runSetupTokenStartup`.
    //
    // Runs before any site exists, so it uses the system connection (B130).
    // It stays on the runtime's system connection even with a database
    // resolver registered: minting the setup token is instance bootstrap, not
    // tenant work, and no tenant (so no route) exists yet.
    // `getSystemConnection()` is typed `unknown` so the runtime package does
    // not depend on postgres-js; both adapters return a postgres-js `Sql`.
    await runSetupTokenStartup({
      db: drizzle(runtime.database.getSystemConnection() as Sql, { schema }),
      env: process.env,
    });

    // Serve the Studio SPA from this process when its bundle is present. Node
    // only: Workers has no filesystem, so on Cloudflare the Studio stays a
    // separate Pages deployment. `serve-studio` is imported nowhere else, which
    // is what keeps `@hono/node-server/serve-static` out of the Workers bundle
    // — the same containment `node-cron` relies on.
    //
    // Mounted after every route in `index.ts` (already registered at import)
    // so the API answers for itself; the module's reserved-prefix list is what
    // stops the SPA catch-all from turning API 404s into HTML.
    const studio = mountStudio(app, process.env as Record<string, string | undefined>);
    if (studio.mounted) {
      console.log(`[lumibase-cms] Serving Studio from ${studio.root}`);
    } else if (studio.reason === 'disabled') {
      console.log('[lumibase-cms] Studio disabled via LUMIBASE_SERVE_STUDIO — running API-only');
    } else if (studio.reason === 'configured-but-missing') {
      // Loud: someone asked for the Studio and named a path that has no
      // index.html. Silently running API-only here is how a broken deployment
      // looks healthy.
      console.warn(
        `[lumibase-cms] LUMIBASE_STUDIO_DIST=${studio.root} has no index.html — running API-only`,
      );
    } else {
      console.log('[lumibase-cms] Studio bundle not present — running API-only');
    }

    server = serve({
      fetch: (request, nodeBindings) => {
        const pressureResponse = pressureLimiter.handle(request);
        if (pressureResponse) return pressureResponse;

        return app.fetch(
          request,
          { ...process.env, ...nodeBindings } as unknown as Bindings,
        );
      },
      port,
    });
    console.log(`[lumibase-cms] Started in ${runtime.runtime} mode on port ${port} (role=${role})`);
    // #1009: extension egress is an operator-level control; say when it is missing.
    void import('./extensions/host/process-host').then(({ extensionEgressWarning }) => {
      const warning = extensionEgressWarning(process.env);
      if (warning) console.warn(warning);
    });
  } else {
    console.log(`[lumibase-cms] HTTP API disabled (role=${role})`);
    workerHealthServer = startWorkerHealthServer(workerHealthPort);
  }

  // ── Realtime WebSocket server (realtime-audience-channels) ──────────────────
  // On Node/Docker there is no Durable Object, so attach a `ws` server to the
  // HTTP server. It shares the in-process hub with the runtime's realtime
  // provider, so `runtime.realtime.publish()` reaches live WS sessions here.
  const jwtSecret = process.env.JWT_SECRET;
  if (runHttp && jwtSecret) {
    const { attachNodeRealtime } = await import('./realtime/node-hub');
    const maxPerSubject = parseInt(process.env.LUMIBASE_REALTIME_MAX_CONNECTIONS_PER_SUBJECT || '0', 10);
    attachNodeRealtime({
      server: server as unknown as HttpServer,
      hub: getSharedRealtimeHub(),
      jwtSecret,
      maxConnectionsPerSubject: Number.isFinite(maxPerSubject) ? maxPerSubject : 0,
    });
    console.log('[lumibase-cms] Realtime WebSocket server attached at /api/v1/realtime');
  } else if (runHttp) {
    console.warn('[lumibase-cms] JWT_SECRET unset — realtime WebSocket server disabled');
  }

  // ── Extension hot reload (#754) — LOCAL DEVELOPMENT ONLY ──────────────────
  // Opt-in via LUMIBASE_EXTENSION_DEV=1 + NODE_ENV=development; refused in
  // production (and validateProductionConfig fails the start if the flag is
  // set there). Subscribes to the loopback `lumibase-ext dev` hub and swaps
  // rebuilt hook/endpoint bundles in without a restart. Node-only: the client
  // is imported dynamically here and nowhere else, so Workers never ships it.
  let extensionDevClient: { stop(): void } | undefined;
  {
    const { resolveExtensionDevConfig } = await import('./extensions/dev-reload/config');
    const devConfig = resolveExtensionDevConfig(process.env as Record<string, string | undefined>);
    if (devConfig.enabled) {
      const [{ startExtensionDevClient }, { devExtensionRegistry }] = await Promise.all([
        import('./extensions/dev-reload/client'),
        import('./extensions/dev-reload/registry'),
      ]);
      extensionDevClient = startExtensionDevClient({
        config: devConfig,
        registry: devExtensionRegistry,
        env: process.env as Record<string, string | undefined>,
      });
    } else if (devConfig.reason !== 'not-requested') {
      console.error(`[extension-dev] hot reload REFUSED: ${devConfig.message}`);
    }
  }

  // Cron tasks stopped on SIGTERM (optional when role=web).
  let rotationTask: ScheduledTask | undefined;
  let pageviewFlushTask: ScheduledTask | undefined;
  let vetoSweepTask: ScheduledTask | undefined;
  let claimSweepTask: ScheduledTask | undefined;
  let staleRunSweepTask: ScheduledTask | undefined;
  let questionSweepTask: ScheduledTask | undefined;
  let schedulerTask: ScheduledTask | undefined;
  let retentionTask: ScheduledTask | undefined;
  let revisionRetentionTask: ScheduledTask | undefined;
  let deploymentPollTask: ScheduledTask | undefined;
  let flowScheduleTask: ScheduledTask | undefined;
  let goalDispatchTask: ScheduledTask | undefined;
  let importTask: ScheduledTask | undefined;
  let localeJobTask: ScheduledTask | undefined;
  let loadGuardTimer: ReturnType<typeof setInterval> | undefined;

  let cdcRoutedSweepTimer: ReturnType<typeof setInterval> | undefined;

  // ── Database resolver seam ─────────────────────────────────────────────
  //
  // Every worker, cron and queue consumer below gets its database from
  // `background` (`node-background.ts`), the Node counterpart of the Workers
  // entry's per-target sweeps and per-message queue routing:
  //
  //  - no resolver registered: `background` is the runtime's system connection
  //    (`rotatorDb`), used exactly as before — one client, same schedule;
  //  - resolver registered: each sweep runs once per target `targets()` lists,
  //    and each queue job runs on the target the resolver names for the job's
  //    `siteId`. A routing failure fails the job (the queue retries it); the
  //    runtime database is never used implicitly.
  const databaseSeam = (await import('./platform/database')).databaseSeamEnabled();

  if (runWorkers) {
  const { routedBackgroundDatabase, runtimeBackgroundDatabase } = await import('./node-background');
  let background: NodeBackgroundDatabase;
  if (databaseSeam) {
    background = routedBackgroundDatabase(runtime);
    console.log(
      '[lumibase-cms] a database resolver is registered: cron sweeps run per database target',
    );
  } else {
  // ── Audit-log retention rotation (admin-setup-wizard task 11.4; Req 15.5;
  //    design §10.2) ─────────────────────────────────────────────────────────
  //
  // The `audit_log` and `login_attempts` tables grow monotonically on the hot
  // path; task 11.3's AuditRotator prunes rows past LUMIBASE_AUDIT_RETENTION_DAYS.
  // This is the SELF-HOSTED NODE half of "actually fire it on a schedule":
  // because this process is long-lived, we drive the prune with `node-cron` on
  // the design's `0 * * * *` cadence (top of every hour).
  //
  // RUNTIME SPLIT — why node-cron lives ONLY here:
  //   `node-cron` is a Node-only dependency (Node timers / process internals)
  //   that does NOT exist on the Cloudflare Workers isolate. It is therefore
  //   imported exclusively from this file — the Node entrypoint bundled by the
  //   esbuild `build:node` target. The Workers build bundles `cloudflare.ts`,
  //   which schedules the SAME rotation via Cloudflare Cron Triggers + the
  //   `scheduled()` handler instead (see cloudflare.ts). `serve.ts` imports
  //   `index.ts` dynamically after observability bootstrap, and `cloudflare.ts`
  //   never imports `serve.ts`, so node-cron can never leak into the Workers bundle.
  //
  // node-cron v4: `schedule()` still auto-starts; `stop()` remains the graceful
  // shutdown hook (see SIGTERM below). Six-field expressions (seconds) stay
  // valid — used by the deployment poll tick. v4 removed
  // `recoverMissedExecutions`: ticks missed while the process was down are
  // not replayed (audit rotation / pageview flush catch up on the next cron).
  //
  // Without a resolver, every worker, cron and queue consumer below shares
  // this Drizzle client. It runs on the SYSTEM connection (B130): most jobs
  // sweep across sites without a site scope, and the audit batcher inserts
  // rows of several sites in one statement, so under `LUMIBASE_DB_RLS=enforce`
  // they need a role with BYPASSRLS (`DATABASE_SYSTEM_URL`). Without a
  // dedicated system connection `getSystemConnection()` is the main pool, as
  // before. Tripwire T3 (`__tests__/rls-scope.wiring.test.ts`) keeps it that
  // way. (With a resolver, the targets' system connections play this role.)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rotatorDb = drizzle(runtime.database.getSystemConnection() as any, { schema });
    background = runtimeBackgroundDatabase(rotatorDb);
  }
  // Queue consumers are not target-aware yet: with a resolver they are not
  // started (they would need a db per job). Cron sweeps below already are.
  const consumers: Pick<NodeBackgroundDatabase, 'consumeSiteJobs' | 'consumeSweepJobs'> = background.routed
    ? { consumeSiteJobs: () => undefined, consumeSweepJobs: () => undefined }
    : background;
  if (background.routed) {
    console.error(
      '[lumibase-cms] a database resolver is registered: Node queue consumers are not target-aware yet and ' +
        'were NOT started (they would run on the runtime database).',
    );
  }

  // Hourly cron. `runScheduledRotation` is best-effort and never throws, so the
  // callback is safe to fire-and-forget; the returned promise only logs the
  // pruned-row count. We deliberately rely on the hourly cron alone (no boot-time
  // prune) to keep startup side-effect-free — the count-trigger path in the
  // audit-context middleware already handles a backlog that accumulates between
  // ticks.
  //
  // With a resolver, the whole pass runs once per target (as the Workers
  // hourly tick does), telemetry included: each target keeps its own one-time
  // telemetry state.
  rotationTask = cron.schedule(
    '0 * * * *',
    leaderLockedCallback(
      'audit-rotation',
      3_300_000,
      async () => {
        await background.sweep(async (db) => {
          await runScheduledRotation(db);
          void runScheduledRefreshTokenPrune(db);
          // Unregistered presigned uploads older than a day (#993).
          void import('./services/files/orphan-sweep').then(({ runScheduledOrphanSweep }) =>
            runScheduledOrphanSweep({ db, storage: runtime.storage }),
          );
          // Weekly "what went live" digest to site admins (#989).
          void import('./modules/content-integrity/digest').then(({ runWeeklyContentDigest }) =>
            runWeeklyContentDigest({ db, realtime: runtime.realtime }),
          );
          void runScheduledReviewRunPurge(db, process.env.DECISION_REVIEW_RETENTION_DAYS);
          // Opt-in anonymous usage telemetry. Off unless the operator enabled it
          // AND named an endpoint; when off it touches neither DB nor network.
          void Promise.all([import('./modules/activation/telemetry'), import('./routes/system')])
            .then(([{ runScheduledTelemetry }, { resolveBuildMetadata }]) =>
              runScheduledTelemetry({
                db,
                env: process.env,
                runtime: 'docker',
                version: resolveBuildMetadata().version,
              }),
            )
            .catch(() => console.error('[telemetry] tick failed'));
        });
      },
      lockOpts,
    ),
  );

  // Pageview flush — every 5 minutes, roll up raw events and drain hot counters
  // into the daily rollup. Best-effort; never throws (see the module doc).
  const { runScheduledPageviewFlush } = await import('./modules/pageviews/scheduled');
  pageviewFlushTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'pageview-flush',
      240_000,
      async () => {
        await background.sweep(async (db) => {
          await runScheduledPageviewFlush(db, runtime);
        });
      },
      lockOpts,
    ),
  );

  if (runHttp) {
  // ── Load-aware autonomy (content-os task 9; Req 9.4/9.5) ─────────────────
  //
  // Feed event-loop pressure samples into the agent load guard: overload
  // pauses reconciler-origin runs at the tool-call boundary (human work is
  // never auto-paused) and a hold-down of continuous calm auto-resumes them.
  const { getLoadGuard } = await import('./services/load-guard-service');
  const loadGuard = getLoadGuard();
    loadGuardTimer = setInterval(() => {
      const sample = pressureLimiter.getSample();
      loadGuard.signal({ overloaded: sample.overloaded, reason: sample.reason });
    }, 5_000);
    loadGuardTimer.unref();
  }

  // ── Async agent runs (content-os task 3; Req 3.2) ────────────────────────
  //
  // Long-lived Node process consumes the `agent-runs` queue so goals created
  // with `execution: 'async'` run outside the request runtime limit. The
  // worker reuses the same Drizzle client as the audit rotator (with a
  // resolver: the db of the job's site) and executes through the harness
  // codepath (capabilities, risk, budget, audit). Cloudflare Workers wire the
  // same handler via their queue consumer export.
  const { AGENT_RUNS_QUEUE, registerAgentRunWorker } = await import('./services/agent-run-worker');
  consumers.consumeSiteJobs(runtime.queue, AGENT_RUNS_QUEUE, (db, queue) => {
    registerAgentRunWorker({
      db,
      cache: runtime.cache,
      search: runtime.search,
      queue,
      // Same KeyProvider the request path uses, so deployment skills work
      // identically whether a run is executed sync or off the queue.
      keys: runtime.keys,
      env: process.env as Record<string, string | undefined>,
      runtime,
    });
  });

  // ── Content indexing (search) ────────────────────────────────────────────
  //
  // Consumes the `content-indexing` queue so create/update/delete keep the
  // search index in sync. Without this consumer the jobs ItemService enqueues
  // never run and search results go stale.
  const { CONTENT_INDEXING_QUEUE, makeConfiguredSet, registerContentIndexingWorker } = await import(
    './services/content-indexing-worker'
  );
  // Index names already configured by this process. One set for the process
  // (index names are `{siteId}__{collection}`), so a consumer registered per
  // routed job does not re-apply the index settings on every job (#863).
  const configuredIndexes = makeConfiguredSet();
  consumers.consumeSiteJobs(runtime.queue, CONTENT_INDEXING_QUEUE, (db, queue) => {
    registerContentIndexingWorker(
      {
        // Re-read the item before applying a snapshot, so a retried job cannot
        // resurrect a deleted item or overwrite a newer one (#857).
        db,
        search: runtime.search,
        queue,
      },
      { configured: configuredIndexes },
    );
  });

  // ── ISR revalidation dispatch (high-load-cache-readiness task 9.4) ────────
  const { REVALIDATION_DISPATCH_QUEUE, registerRevalidationWorker } = await import('./services/content-invalidation');
  consumers.consumeSiteJobs(runtime.queue, REVALIDATION_DISPATCH_QUEUE, (db, queue) => {
    registerRevalidationWorker({ db, queue });
  });

  // ── Async audit-log batch writer (high-load-cache-readiness task 12.1) ───
  //
  // With a resolver the batcher and the shared audit queue are not used: a
  // batch mixes sites, which may live on different targets. As on Workers,
  // `AuditLogger` then writes each row synchronously on the db it was given
  // (the request's routed db, or a sweep's target db). Jobs already in the
  // queue are still drained, one row per job on its site's target.
  const { AUDIT_LOG_QUEUE, registerAuditLogWorker, writeAuditQueueJob } = await import('./modules/audit/worker');
  if (background.routed) {
    consumers.consumeSiteJobs(runtime.queue, AUDIT_LOG_QUEUE, (db, queue) => {
      queue.process<AuditQueueJob>(AUDIT_LOG_QUEUE, (job) => writeAuditQueueJob(db, job.data));
    });
  } else {
    consumers.consumeSiteJobs(runtime.queue, AUDIT_LOG_QUEUE, (db, queue) => {
      registerAuditLogWorker({ db, queue });
    });
  }

  // ── Change Feed dispatch (cdc-extension-integration Req 4.7) ────────────
  //
  // Consumes the `cdc-dispatch` queue (latency path) and runs the 30s sweep
  // (correctness backstop) that delivers outbox events to webhook/extension
  // subscriptions. Without it, push subscriptions never receive events —
  // pull consumers are unaffected.
  const {
    CDC_DISPATCH_QUEUE,
    SWEEP_INTERVAL_MS: CDC_SWEEP_INTERVAL_MS,
    registerCdcDispatchWorker,
    runCdcDispatchSweep,
    CdcDispatcher,
    createWebhookEnvelopeSender,
    DrizzleDeliveryLog,
    DrizzleSubscriptionDispatchStore,
  } = await import('./modules/cdc/change-feed/dispatcher');
  const { DrizzleCdcEventStore } = await import('./modules/cdc/change-feed/feed-reader');
  const { ExtensionEnvelopeSender, SandboxCdcSubscriberLoader } = await import(
    './modules/cdc/change-feed/extension-sender'
  );
  const { DrizzleRetentionStore, pruneChangeFeed, readRetentionDays } = await import(
    './modules/cdc/change-feed/retention'
  );
  const cdcDepsOn = (db: Database) => {
    const cdcSubscriptionStore = new DrizzleSubscriptionDispatchStore(db);
    return {
      subscriptions: cdcSubscriptionStore,
      prune: async (siteId: string) => {
        await pruneChangeFeed(
          {
            store: new DrizzleRetentionStore(db),
            retentionDays: await readRetentionDays(db, siteId),
          },
          siteId,
        );
      },
      buildDispatcher: () =>
        new CdcDispatcher({
          eventStore: new DrizzleCdcEventStore(db),
          subscriptions: cdcSubscriptionStore,
          deliveryLog: new DrizzleDeliveryLog(db),
          senders: {
            webhook: createWebhookEnvelopeSender(db),
            extension: new ExtensionEnvelopeSender({
              loader: new SandboxCdcSubscriberLoader(
                db,
                process.env as Record<string, unknown>,
              ),
            }),
          },
          cache: runtime.cache,
        }),
    };
  };
  consumers.consumeSiteJobs(runtime.queue, CDC_DISPATCH_QUEUE, (db, queue) => {
    registerCdcDispatchWorker({
      queue,
      ...cdcDepsOn(db),
      // Unrouted: the consumer starts the 30s backstop on this db, as before.
      // Routed: the backstop runs below, once per target.
      backstop: !background.routed,
    });
  });
  if (background.routed) {
    cdcRoutedSweepTimer = setInterval(
      () => background.sweep((db) => runCdcDispatchSweep(cdcDepsOn(db))).catch(() => undefined),
      CDC_SWEEP_INTERVAL_MS,
    );
    cdcRoutedSweepTimer.unref();
  }

  // ── Flow event trigger (visual-flow-builder Req 1) ───────────────────────
  //
  // Consumes the `flow-events` queue: ItemService enqueues one job per
  // matching active event-flow on create/update/delete; this worker executes
  // the flow and records the run. Without it, event flows never fire.
  const { FLOW_EVENTS_QUEUE, registerFlowEventWorker } = await import('./services/flow-dispatch');
  consumers.consumeSiteJobs(runtime.queue, FLOW_EVENTS_QUEUE, (db, queue) => {
    registerFlowEventWorker({
      cache: runtime.cache,
      db,
      queue,
      keys: runtime.keys,
      env: process.env as Record<string, string | undefined>,
    });
  });

  // ── Manual flow runs + AI chat async (high-load task 17) ────────────────
  const { FLOW_RUNS_QUEUE, registerFlowRunsWorker } = await import('./services/flow-run-service');
  consumers.consumeSiteJobs(runtime.queue, FLOW_RUNS_QUEUE, (db, queue) => {
    registerFlowRunsWorker({
      cache: runtime.cache,
      db,
      queue,
      keys: runtime.keys,
      env: process.env as Record<string, string | undefined>,
    });
  });

  // ── Veto-window commits (content-os task 14; Req 13.3/13.5) ─────────────
  //
  // Primary path: delayed queue jobs fire at each staging's autoCommitAt.
  // Safety net: a 5-minute sweep commits anything the queue missed (lost
  // jobs, queue-less runtimes). Both converge on VetoService.commit, which
  // re-checks status and deadline — no premature or double commits.
  const { VETO_COMMITS_QUEUE, registerVetoCommitWorker, sweepDueVetoCommits } = await import(
    './services/veto-commit-worker'
  );
  consumers.consumeSiteJobs(runtime.queue, VETO_COMMITS_QUEUE, (db, queue) => {
    registerVetoCommitWorker({ db, cache: runtime.cache, search: runtime.search, queue });
  });
  vetoSweepTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'veto-sweep',
      240_000,
      async () => {
        await background.sweep(async (db) => {
          await sweepDueVetoCommits({ db, cache: runtime.cache, search: runtime.search, queue: runtime.queue }).catch(
            (err) => {
              console.error('[veto-sweep] failed', formatSafeError(err));
            },
          );
        });
      },
      lockOpts,
    ),
  );

  // ── Abandoned approval claims (#453) ────────────────────────────────────
  //
  // Deciding an approval claims the row (`pending → deciding`) so exactly one
  // decision executes it. Every in-process failure path settles that claim;
  // what none of them can cover is the process dying mid-execution, which
  // leaves the row `deciding` — stuck, and invisible to Mission Control's
  // `status === 'pending'` inbox. This sweep moves claims older than the
  // staleness window to `failed`, so recovery goes through the same explicit
  // reopen gate an in-process failure does. Guarded conditional updates, so it
  // can never interrupt a live execution.
  const { sweepStaleApprovalClaims } = await import('./services/approval-claim-sweeper');
  claimSweepTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'approval-claim-sweep',
      240_000,
      async () => {
        await background.sweep(async (db) => {
          await sweepStaleApprovalClaims({ db })
            .then((released) => {
              for (const claim of released) {
                console.warn(
                  '[approval-claim-sweep] quarantined abandoned claim',
                  JSON.stringify({
                    approvalId: claim.approvalId,
                    siteId: claim.siteId,
                    heldForMs: claim.heldForMs,
                  }),
                );
              }
            })
            .catch((err) => {
              console.error('[approval-claim-sweep] failed', formatSafeError(err));
            });
        });
      },
      lockOpts,
    ),
  );

  // ── Abandoned agent run sweep (#481 R3.1) ──────────────────────────────────
  //
  // A worker that dies mid-run leaves `agent_runs` on `running`. The queue claim
  // deliberately refuses to take such a run over — age cannot prove the first
  // attempt had no side effect, and taking it over wrote the same item twice in a
  // measured probe — so without this sweep the row would stay `running` forever:
  // read as in-flight by the dispatcher, absent from the approvals inbox.
  //
  // Quarantining moves it to `failed` with `stopReason: 'stale_unverified'`, which
  // is a state an operator can act on. Guarded conditional updates, so a run that
  // finishes normally in the meantime is never overwritten.
  const { sweepStaleRuns } = await import('./services/agent-run-service');
  staleRunSweepTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'agent-run-stale-sweep',
      240_000,
      async () => {
        await background.sweep(async (db) => {
          await sweepStaleRuns({ db })
            .then((swept) => {
              for (const run of swept) {
                console.warn(
                  '[agent-run-stale-sweep] quarantined abandoned run',
                  JSON.stringify({ runId: run.runId, siteId: run.siteId, goalId: run.goalId }),
                );
              }
            })
            .catch((err) => {
              console.error('[agent-run-stale-sweep] failed', formatSafeError(err));
            });
        });
      },
      lockOpts,
    ),
  );

  // ── askUser question timeout (#710) ────────────────────────────────────────
  //
  // A run parked on a question holds no worker and no lock, so nothing else
  // would ever notice its deadline. This sweep expires overdue questions and
  // fails their runs with `stopReason: 'question_timeout'`, which frees the goal
  // for the dispatcher. Each step is a guarded conditional update, so an answer
  // that lands first is never overwritten. Same 5-minute tick on Workers.
  const { sweepExpiredQuestions } = await import('./services/agent-question-service');
  questionSweepTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'agent-question-sweep',
      240_000,
      async () => {
        await background.sweep(async (db) => {
          await sweepExpiredQuestions({ db })
            .then((expired) => {
              for (const question of expired) {
                console.warn('[agent-question-sweep] question expired', JSON.stringify(question));
              }
            })
            .catch((err) => {
              console.error('[agent-question-sweep] failed', formatSafeError(err));
            });
        });
      },
      lockOpts,
    ),
  );

  // ── Content scheduler (regulated-content-readiness task 7; Req 7.3/7.4) ──
  //
  // A 1-minute tick applies due publish/unpublish transitions. Each flip is a
  // guarded conditional update so catch-up runs after downtime never
  // double-fire side-effects (Req 7.6).
  //
  // The `content-scheduler` queue job carries no site (it means "run the tick
  // now"), so with a resolver it runs the tick once per target, like the cron.
  const { SCHEDULER_QUEUE, registerSchedulerWorker, runSchedulerTick, sweepRetention } = await import(
    './services/scheduler-worker'
  );
  consumers.consumeSweepJobs(runtime.queue, SCHEDULER_QUEUE, (db, queue) => {
    registerSchedulerWorker({ db, queue });
  });
  schedulerTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'content-scheduler',
      50_000,
      async () => {
        await background.sweep(async (db) => {
          await runSchedulerTick({ db, queue: runtime.queue }).catch((err) => {
            console.error('[content-scheduler] tick failed', formatSafeError(err));
          });
        });
      },
      lockOpts,
    ),
  );
  // Retention sweep runs hourly (Req 12.2) — heavier than the publish tick.
  retentionTask = cron.schedule(
    '17 * * * *',
    leaderLockedCallback(
      'retention-sweep',
      3_300_000,
      async () => {
        await background.sweep(async (db) => {
          await sweepRetention({ db, queue: runtime.queue }).catch((err) => {
            console.error('[retention-sweep] failed', formatSafeError(err));
          });
        });
      },
      lockOpts,
    ),
  );
  // Revision retention (#693): prunes revisions per `meta.revisionRetention`.
  const { sweepRevisionRetention } = await import('./services/revision-retention');
  revisionRetentionTask = cron.schedule(
    '23 * * * *',
    leaderLockedCallback(
      'revision-retention',
      3_300_000,
      async () => {
        await background.sweep(async (db) => {
          await sweepRevisionRetention({ db }).catch((err) => {
            console.error('[revision-retention] failed', formatSafeError(err));
          });
        });
      },
      lockOpts,
    ),
  );

  // ── Reconciler goal dispatch (#455) ─────────────────────────────────────
  //
  // The reconciler creates goals; this tick is what turns them into runs. Before
  // it existed, a reconciler goal was terminal: it was created, the drift flipped
  // to `assigned` with the goal id, and nothing anywhere executed it — and
  // because `planReconciliation` skips drifts that already carry a goal, the
  // unexecutable goal locked that drift out of every later cycle.
  //
  // One minute is deliberate: each pass advances a goal by at most one step
  // (draft → promote → verify), and the promote step waits on a human approval,
  // so a faster tick would only re-observe the same waiting state. The pass is
  // leader-locked because two processes dispatching the same goal would create
  // two runs for one drift.
  //
  // The callback is `async` and AWAITS the tick. Every cron callback in this file
  // used to be `() => { void work(); }`, which returns `undefined` immediately —
  // so `leaderLockedCallback`'s `await fn()` completed at once and released the
  // lock while the work was still running. Measured with the real helper and a
  // fake Redis: `lockReleased=true` while `workDone=false`. The lock therefore
  // guaranteed nothing, for any of these jobs; `goal-dispatch` is simply the one
  // where the consequence is two runs for one drift. `serve-cron-await.test.ts`
  // keeps the shape from coming back.
  // ── Background imports (#726) ───────────────────────────────────────────
  //
  // Each upload starts processing in its own request; this tick resumes jobs
  // whose lease expired (restart, crash) and starts queued jobs that waited on
  // the per-site concurrency limit.
  const { runImportTick, resolveImportConfig } = await import('./services/import-service');
  const importConfig = resolveImportConfig(process.env as Record<string, string | undefined>);
  importTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'import-resume',
      55_000,
      async () => {
        await background.sweep(async (db) => {
          await runImportTick(
            { db, config: importConfig, realtime: runtime.realtime, env: process.env as Record<string, unknown> },
            { budgetMs: 50_000 },
          ).catch((err) => {
            console.error('[import] tick failed', formatSafeError(err));
          });
        });
      },
      lockOpts,
    ),
  );

  // ── Locale generator (#714) ─────────────────────────────────────────────
  // Same shape as imports: the creating request drives the first chunk; this
  // tick resumes jobs whose lease expired.
  const { runLocaleJobTick } = await import('./services/locale-generation-service');
  const { localeJobDeps } = await import('./routes/locale-generation');
  localeJobTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'locale-generation-resume',
      55_000,
      async () => {
        await background.sweep(async (db) => {
          await runLocaleJobTick(localeJobDeps(db, process.env as unknown as Bindings), { budgetMs: 50_000 }).catch((err) => {
            console.error('[locale-generation] tick failed', formatSafeError(err));
          });
        });
      },
      lockOpts,
    ),
  );

  const { runGoalDispatchTick } = await import('./services/goal-dispatch-service');
  goalDispatchTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'goal-dispatch',
      50_000,
      async () => {
        await background.sweep(async (db) => {
          await runGoalDispatchTick({ db, queue: runtime.queue })
            .then((summary) => {
              if (summary.dispatched > 0 || summary.blocked > 0 || summary.completed > 0) {
                console.log('[goal-dispatch] pass', JSON.stringify(summary));
              }
            })
            .catch((err) => {
              console.error('[goal-dispatch] tick failed', formatSafeError(err));
            });
        });
      },
      lockOpts,
    ),
  );

  // ── Deployment status poller (deployment-integrations task 9; Req 3.4) ──
  //
  // A 30-second sweep syncs every non-terminal deployment from its Provider.
  // Each sync is a guarded conditional update (only flips queued/building),
  // and a single provider error never aborts the sweep, so re-running is a
  // no-op (idempotent).
  const { DEPLOYMENT_POLL_QUEUE, registerStatusPoller, sweepAllSites } = await import(
    './services/deployment/status-poller'
  );
  consumers.consumeSiteJobs(runtime.queue, DEPLOYMENT_POLL_QUEUE, (db, queue) => {
    registerStatusPoller({ db, keys: runtime.keys, queue });
  });
  deploymentPollTask = cron.schedule(
    '*/30 * * * * *',
    leaderLockedCallback(
      'deployment-poll',
      25_000,
      async () => {
        await background.sweep(async (db) => {
          await sweepAllSites({ db, keys: runtime.keys, queue: runtime.queue }).catch((err) => {
            console.error('[deployment-poll] sweep failed', formatSafeError(err));
          });
        });
      },
      lockOpts,
    ),
  );

  // ── Flow schedule tick (visual-flow-builder task 4.x) ───────────────────
  //
  // The event-triggered flow consumer is `registerFlowEventWorker` (above).
  // Schedule flows need a periodic sweep: a 1-minute tick enqueues every flow
  // whose `next_run_at` is due onto the same `flow-events` queue (nextRunAt is
  // advanced before enqueue so a slow job never re-fires the same flow).
  const { runDueScheduledFlows } = await import('./services/flow-scheduler');
  flowScheduleTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'flow-schedule',
      50_000,
      async () => {
        await background.sweep(async (db) => {
          await runDueScheduledFlows({ db, queue: runtime.queue }).catch((err) => {
            console.error('[flow-schedule] tick failed', formatSafeError(err));
          });
        });
      },
      lockOpts,
    ),
  );

  // ── Envelope migration consumer (regulated-content-readiness task 3.6) ──
  //
  // Drains background migrations enqueued when an operator toggles
  // `encryption.envelope`. Batched, resumable, idempotent — safe to re-run.
  const { ENVELOPE_MIGRATION_QUEUE, registerEnvelopeMigrationWorker } = await import(
    './services/envelope-migration-worker'
  );
  consumers.consumeSiteJobs(runtime.queue, ENVELOPE_MIGRATION_QUEUE, (db, queue) => {
    registerEnvelopeMigrationWorker({ db, keyProvider: runtime.keys, queue });
  });
  } // runWorkers

  const closeServers = (onClosed: () => void) => {
    const pending: Promise<void>[] = [];
    if (server) {
      pending.push(
        new Promise((resolve) => {
          server!.close(() => resolve());
        }),
      );
    }
    if (workerHealthServer) {
      pending.push(
        new Promise((resolve) => {
          workerHealthServer!.close(() => resolve());
        }),
      );
    }
    if (pending.length === 0) {
      onClosed();
      return;
    }
    void Promise.all(pending).then(onClosed);
  };

  // Graceful shutdown with 10s timeout
  process.on('SIGTERM', () => {
    console.log('[lumibase-cms] SIGTERM received, shutting down...');

    rotationTask?.stop();
    pageviewFlushTask?.stop();
    vetoSweepTask?.stop();
    claimSweepTask?.stop();
    staleRunSweepTask?.stop();
    questionSweepTask?.stop();
    schedulerTask?.stop();
    retentionTask?.stop();
    revisionRetentionTask?.stop();
    deploymentPollTask?.stop();
    flowScheduleTask?.stop();
    goalDispatchTask?.stop();
    importTask?.stop();
    localeJobTask?.stop();
    extensionDevClient?.stop();
    if (runHttp) {
      pressureLimiter.stop();
    }
    if (loadGuardTimer) {
      clearInterval(loadGuardTimer);
    }
    if (cdcRoutedSweepTimer) {
      clearInterval(cdcRoutedSweepTimer);
    }

    // Force exit after 10 seconds if graceful shutdown stalls
    const forceTimeout = setTimeout(() => {
      console.error('[lumibase-cms] Graceful shutdown timed out after 10s, forcing exit.');
      process.exit(1);
    }, 10_000);
    forceTimeout.unref();

    closeServers(async () => {
      try {
        await observability.shutdown();
      } catch (err) {
        console.error('[lumibase-cms] Error shutting down observability:', formatSafeError(err));
      }
      try {
        await runtime.database.close();
      } catch (err) {
        console.error('[lumibase-cms] Error closing database connection:', formatSafeError(err));
      }
      // The database targets' connections belong to the resolver; let it
      // release them. A no-op without a resolver (or one without `close`).
      // Imported lazily like the rest of `./platform` here (loaded with the app).
      await (await import('./platform/database')).closeDatabaseResolver();
      clearTimeout(forceTimeout);
      process.exit(0);
    });
  });
}

/**
 * Start function for a deployment entry that wraps this one. Reach it through
 * `startNodeServer` in `./node`, which is what turns the autostart below off.
 */
export { main as startNodeServer };

// Running this file (`node dist/serve.cjs`, `tsx src/serve.ts`) starts the
// server, as it always has. A wrapping entry loads it through `./node`, which
// disables the autostart first and then calls `startNodeServer()` itself.
if (nodeAutostartEnabled()) {
  main().catch((err) => {
    console.error('[lumibase-cms] Failed to start:', formatSafeError(err));
    process.exit(1);
  });
}
