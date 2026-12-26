import type { EnvironmentLimitsEnv } from './services/environments/limits';
import { serve } from '@hono/node-server';
import type { Server as HttpServer } from 'node:http';
// Node-only entry: `@lumibase/runtime/node` carries `createRuntime` (which
// branches between adapters) and the ioredis-backed leader lock, and
// `@lumibase/runtime/docker` the Docker adapters. Neither is exported from the
// package root, because doing so put them in the Cloudflare Worker bundle and
// broke Worker startup — see the note atop `packages/runtime/src/index.ts`.
import { createRuntime, leaderLockedCallback } from '@lumibase/runtime/node';
import { createNodePinnedTransport, createRealtimeTransportFromEnv, getSharedRealtimeHub } from '@lumibase/runtime/docker';
import { configureOutboundGuard } from './services/ssrf-guard';
import { drizzle } from 'drizzle-orm/postgres-js';
import type { Sql } from 'postgres';
import { schema, type Database } from '@lumibase/database';
import type { SiteDatabasePass } from './platform/database';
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
import { assertSessionTtlConfig } from './services/auth/token-audience';
import type { Bindings } from './env';
import { nodeAutostartEnabled } from './node-autostart';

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
  // Every environment, not only production: a mistyped token lifetime must
  // fail the start, not silently issue tokens with another lifetime.
  assertSessionTtlConfig(process.env);
  // SSRF guard (services/ssrf-guard.ts): resolve every outbound hostname,
  // refuse private answers, and connect to the address that was checked (DNS
  // rebinding). `OUTBOUND_ALLOW_PRIVATE_HOSTS` names the internal services an
  // operator allows; an invalid entry fails the start here.
  configureOutboundGuard({
    transport: createNodePinnedTransport(),
    allowPrivateHosts: process.env.OUTBOUND_ALLOW_PRIVATE_HOSTS,
  });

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

  // ── Realtime cross-replica transport (#354) ────────────────────────────────
  // Every role attaches it: a worker-role process publishes realtime events
  // (flows, digests) that must reach the WS sessions held by web replicas.
  // Redis pub/sub when REDIS_URL is set, else Postgres LISTEN/NOTIFY on the
  // database; LUMIBASE_REALTIME_TRANSPORT=memory keeps the hub in-process (the
  // single-replica behaviour).
  const realtimeTransport = createRealtimeTransportFromEnv(process.env as Record<string, string | undefined>);
  if (realtimeTransport) {
    getSharedRealtimeHub().attachTransport(realtimeTransport);
    console.log(`[lumibase-cms] Realtime fan-out across replicas via ${realtimeTransport.status().transport}`);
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
  let templateEffectsSweepTask: ScheduledTask | undefined;
  let claimSweepTask: ScheduledTask | undefined;
  let staleRunSweepTask: ScheduledTask | undefined;
  let questionSweepTask: ScheduledTask | undefined;
  let approvalExpiryTask: ScheduledTask | undefined;
  let schedulerTask: ScheduledTask | undefined;
  let retentionTask: ScheduledTask | undefined;
  let revisionRetentionTask: ScheduledTask | undefined;
  let uploadExpiryTask: ScheduledTask | undefined;
  let coeditRetentionTask: ScheduledTask | undefined;
  let flowRunSweepTask: ScheduledTask | undefined;
  let accountFilterTask: ScheduledTask | undefined;
  let videoSweepTask: ScheduledTask | undefined;
  let malwareScanSweepTask: ScheduledTask | undefined;
  let deploymentPollTask: ScheduledTask | undefined;
  let flowScheduleTask: ScheduledTask | undefined;
  let goalDispatchTask: ScheduledTask | undefined;
  let importTask: ScheduledTask | undefined;
  let localeJobTask: ScheduledTask | undefined;
  let environmentForkTask: ScheduledTask | undefined;
  let membersTask: ScheduledTask | undefined;
  let formRoutingTask: ScheduledTask | undefined;
  let activityPubTask: ScheduledTask | undefined;
  let releasePullTask: ScheduledTask | undefined;
  let loadGuardTimer: ReturnType<typeof setInterval> | undefined;

  if (runWorkers) {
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
  // Every worker, cron and queue consumer below shares this Drizzle client.
  // It runs on the SYSTEM connection (B130): most jobs sweep across sites
  // without a site scope, and the audit batcher inserts rows of several sites
  // in one statement, so under `LUMIBASE_DB_RLS=enforce` they need a role
  // with BYPASSRLS (`DATABASE_SYSTEM_URL`). Without a dedicated system
  // connection `getSystemConnection()` is the main pool, as before.
  // Tripwire T3 (`__tests__/rls-scope.wiring.test.ts`) keeps it that way.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const rotatorDb = drizzle(runtime.database.getSystemConnection() as any, { schema });
  // Tenant state gate (platform extension point) for every consumer and sweep
  // below that works for one site at a time. Allows everything, without a
  // lookup, unless a deployment entry registered a guard.
  const { openSiteScope, siteWorkGate } = await import('./platform/tenant-state');
  const tenantGate = siteWorkGate({ runtime, db: rotatorDb });

  // Per-site database (#1110). Queue consumers call `jobDbFor(deps.db, siteId)`
  // per job; every cron task below runs through `perDatabase`, once per
  // database with the sites that database serves (`forEachSiteDatabase`).
  // With no database resolver registered both are `rotatorDb` for every site:
  // one pass, no scope, no extra statement — exactly the code before #1110.
  const { attachSiteDatabases, forEachSiteDatabase } = await import('./platform/database');
  attachSiteDatabases({ db: rotatorDb, runtime });
  const perDatabase = <T>(tag: string, run: (pass: SiteDatabasePass) => Promise<T>): Promise<T[]> =>
    forEachSiteDatabase(rotatorDb, run, { tag });
  // What still runs on the default database for every site, said out loud.
  const { warnUnroutedDatabasePaths } = await import('./platform/routing-coverage');
  const { isPlatformSeamRegistered } = await import('./platform/registry');
  warnUnroutedDatabasePaths({ registered: isPlatformSeamRegistered('database'), runtime: 'docker' });

  // Hourly cron. `runScheduledRotation` is best-effort and never throws, so the
  // callback is safe to fire-and-forget; the returned promise only logs the
  // pruned-row count. We deliberately rely on the hourly cron alone (no boot-time
  // prune) to keep startup side-effect-free — the count-trigger path in the
  // audit-context middleware already handles a backlog that accumulates between
  // ticks.
  rotationTask = cron.schedule(
    '0 * * * *',
    leaderLockedCallback(
      'audit-rotation',
      3_300_000,
      async () => {
        await perDatabase('audit-rotation', (pass) =>
          runScheduledRotation(pass.db, console, { scope: pass.scope }),
        ).catch((err) => console.error('[audit-rotation] failed', formatSafeError(err)));
        void perDatabase('refresh-token-prune', (pass) =>
          runScheduledRefreshTokenPrune(pass.db, { scope: pass.scope }),
        ).catch((err) => console.error('[refresh-token-prune] failed', formatSafeError(err)));
        // Never-upgraded guest accounts past their lifetime. `users` is
        // identity-global: one pass on the system connection, not per site.
        void import('./modules/anonymous-auth/service')
          .then(({ runScheduledAnonymousCleanup }) => runScheduledAnonymousCleanup(rotatorDb))
          .catch((err) => console.error('[anonymous-cleanup] failed', formatSafeError(err)));
        // Unregistered presigned uploads older than a day (#993).
        void import('./services/files/orphan-sweep')
          .then(({ runScheduledOrphanSweep }) =>
            perDatabase('orphan-sweep', (pass) =>
              runScheduledOrphanSweep({ db: pass.db, storage: runtime.storage, scope: pass.scope }),
            ),
          )
          .catch((err) => console.error('[orphan-sweep] failed', formatSafeError(err)));
        // Expired, closed-PR and orphaned PR preview sites (#352).
        void import('./modules/git-integration/preview')
          .then(({ runScheduledPreviewSweep }) =>
            perDatabase('preview-sweep', (pass) => runScheduledPreviewSweep({ db: pass.db, scope: pass.scope })),
          )
          .catch((err) => console.error('[preview-sweep] failed', formatSafeError(err)));
        // Weekly "what went live" digest to site admins (#989).
        void import('./modules/content-integrity/digest')
          .then(({ runWeeklyContentDigest }) =>
            perDatabase('content-digest', (pass) =>
              runWeeklyContentDigest({ db: pass.db, realtime: runtime.realtime, scope: pass.scope, tenantGate }),
            ),
          )
          .catch((err) => console.error('[content-digest] failed', formatSafeError(err)));
        void perDatabase('review-run-purge', (pass) =>
          runScheduledReviewRunPurge(pass.db, process.env.DECISION_REVIEW_RETENTION_DAYS, console, { scope: pass.scope }),
        ).catch((err) => console.error('[review-run-purge] failed', formatSafeError(err)));
        // Opt-in anonymous usage telemetry. Off unless the operator enabled it
        // AND named an endpoint; when off it touches neither DB nor network.
        // Counts the default database only (#1110: a report, not site work).
        void Promise.all([import('./modules/activation/telemetry'), import('./routes/system')])
          .then(([{ runScheduledTelemetry }, { resolveBuildMetadata }]) =>
            runScheduledTelemetry({
              db: rotatorDb,
              env: process.env,
              runtime: 'docker',
              version: resolveBuildMetadata().version,
            }),
          )
          .catch(() => console.error('[telemetry] tick failed'));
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
        await perDatabase('pageview-flush', (pass) =>
          runScheduledPageviewFlush(pass.db, runtime, console, { scope: pass.scope }),
        ).catch((err) => console.error('[pageview-flush] failed', formatSafeError(err)));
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

  // Up to 2.6 every health check left a job on this queue, which nothing reads.
  void (async () => {
    await (runtime.queue as { removeQueue?(name: string): Promise<void> }).removeQueue?.('_health');
  })().catch((err: unknown) => {
    console.warn('[lumibase-cms] could not remove old health-check jobs:', err instanceof Error ? err.message : err);
  });

  // ── Async agent runs (content-os task 3; Req 3.2) ────────────────────────
  //
  // Long-lived Node process consumes the `agent-runs` queue so goals created
  // with `execution: 'async'` run outside the request runtime limit. The
  // worker reuses the same Drizzle client as the audit rotator and executes
  // through the harness codepath (capabilities, risk, budget, audit).
  // Cloudflare Workers wire the same handler via their queue consumer export.
  const { registerAgentRunWorker } = await import('./services/agent-run-worker');
  registerAgentRunWorker({
    db: rotatorDb,
    cache: runtime.cache,
    search: runtime.search,
    queue: runtime.queue,
    // Same KeyProvider the request path uses, so deployment skills work
    // identically whether a run is executed sync or off the queue.
    keys: runtime.keys,
    tenantGate,
    env: process.env as Record<string, string | undefined>,
    runtime,
  });

  // ── Content indexing (search) ────────────────────────────────────────────
  //
  // Consumes the `content-indexing` queue so create/update/delete keep the
  // search index in sync. Without this consumer the jobs ItemService enqueues
  // never run and search results go stale.
  const { registerContentIndexingWorker } = await import(
    './services/content-indexing-worker'
  );
  const { retrievalIndexerFor } = await import('./services/retrieval-indexer');
  const retrieval = retrievalIndexerFor({ db: rotatorDb, search: runtime.search, env: process.env, runtime });
  registerContentIndexingWorker({
    // Re-read the item before applying a snapshot, so a retried job cannot
    // resurrect a deleted item or overwrite a newer one (#857).
    db: rotatorDb,
    search: runtime.search,
    queue: runtime.queue,
    tenantGate,
    // Retrieval chunk index (ADR-016), opt-in with LUMIBASE_RETRIEVAL_INDEX.
    ...(retrieval ? { retrieval } : {}),
  });

  // ── ISR revalidation dispatch (high-load-cache-readiness task 9.4) ────────
  const { registerRevalidationWorker } = await import('./services/content-invalidation');
  registerRevalidationWorker({ db: rotatorDb, queue: runtime.queue, tenantGate });

  // ── Async audit-log batch writer (high-load-cache-readiness task 12.1) ───
  const { registerAuditLogWorker } = await import('./modules/audit/worker');
  registerAuditLogWorker({ db: rotatorDb, queue: runtime.queue });

  // ── Change Feed dispatch (cdc-extension-integration Req 4.7) ────────────
  //
  // Consumes the `cdc-dispatch` queue (latency path) and runs the 30s sweep
  // (correctness backstop) that delivers outbox events to webhook/extension
  // subscriptions. Without it, push subscriptions never receive events —
  // pull consumers are unaffected.
  const {
    registerCdcDispatchWorker,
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
  // The dispatcher deps over one database. Built once for the default db; for
  // a database a resolver routes sites to, the worker builds them per job or
  // sweep pass (#1110), so the outbox is read where the site wrote it.
  const cdcDepsFor = (cdcDb: Database) => {
    const subscriptions = new DrizzleSubscriptionDispatchStore(cdcDb);
    return {
      subscriptions,
      prune: async (siteId: string) => {
        await pruneChangeFeed(
          {
            store: new DrizzleRetentionStore(cdcDb),
            retentionDays: await readRetentionDays(cdcDb, siteId),
          },
          siteId,
        );
      },
      buildDispatcher: () =>
        new CdcDispatcher({
          eventStore: new DrizzleCdcEventStore(cdcDb),
          subscriptions,
          deliveryLog: new DrizzleDeliveryLog(cdcDb),
          senders: {
            webhook: createWebhookEnvelopeSender(cdcDb),
            extension: new ExtensionEnvelopeSender({
              loader: new SandboxCdcSubscriberLoader(cdcDb, process.env as Record<string, unknown>),
            }),
          },
          cache: runtime.cache,
        }),
    };
  };
  registerCdcDispatchWorker({
    queue: runtime.queue,
    tenantGate,
    ...cdcDepsFor(rotatorDb),
    db: rotatorDb,
    forDatabase: cdcDepsFor,
  });

  // ── Flow event trigger (visual-flow-builder Req 1) ───────────────────────
  //
  // Consumes the `flow-events` queue: ItemService enqueues one job per
  // matching active event-flow on create/update/delete; this worker executes
  // the flow and records the run. Without it, event flows never fire.
  const { EmailService: FlowEmailService } = await import('./services/email/email-service');
  const flowEmail = FlowEmailService.fromEnv(process.env as never);
  const { registerFlowEventWorker } = await import('./services/flow-dispatch');
  registerFlowEventWorker({
    cache: runtime.cache,
    db: rotatorDb,
    queue: runtime.queue,
    keys: runtime.keys,
    env: process.env as Record<string, string | undefined>,
    email: flowEmail,
    tenantGate,
  });

  // ── Manual flow runs + AI chat async (high-load task 17) ────────────────
  const { registerFlowRunsWorker } = await import('./services/flow-run-service');
  registerFlowRunsWorker({
    cache: runtime.cache,
    db: rotatorDb,
    queue: runtime.queue,
    keys: runtime.keys,
    env: process.env as Record<string, string | undefined>,
    email: flowEmail,
    tenantGate,
  });

  // ── Veto-window commits (content-os task 14; Req 13.3/13.5) ─────────────
  //
  // Primary path: delayed queue jobs fire at each staging's autoCommitAt.
  // Safety net: a 5-minute sweep commits anything the queue missed (lost
  // jobs, queue-less runtimes). Both converge on VetoService.commit, which
  // re-checks status and deadline — no premature or double commits.
  const { registerVetoCommitWorker, sweepDueVetoCommits } = await import(
    './services/veto-commit-worker'
  );
  const vetoWorkerDeps = {
    db: rotatorDb,
    cache: runtime.cache,
    search: runtime.search,
    queue: runtime.queue,
    tenantGate,
  };
  registerVetoCommitWorker(vetoWorkerDeps);
  vetoSweepTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'veto-sweep',
      240_000,
      async () => {
        await perDatabase('veto-sweep', (pass) =>
          sweepDueVetoCommits({ ...vetoWorkerDeps, db: pass.db, scope: pass.scope }),
        ).catch((err) => {
          console.error('[veto-sweep] failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // ── Backend template install effects (epic #900 review P1) ───────────────
  //
  // An install commits schema, seed, provenance, audit and CDC outbox rows in
  // one transaction; cache invalidation and the CDC dispatch nudge run after
  // commit. A process dying in between leaves `effects_completed_at` NULL —
  // this sweep pays that debt (idempotent effects, conditional mark).
  const { reconcileBackendTemplateInstallations } = await import('./services/backend-templates/installer');
  templateEffectsSweepTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'backend-template-effects-sweep',
      240_000,
      async () => {
        await perDatabase('backend-template-effects-sweep', (pass) =>
          reconcileBackendTemplateInstallations({
            db: pass.db,
            cache: runtime.cache,
            edgeCache: runtime.edgeCache,
            queue: runtime.queue,
            scope: pass.scope,
            tenantGate,
          }),
        )
          .then((summaries) => {
            for (const summary of summaries) {
              if (summary.scanned > 0) console.log('[backend-template-effects-sweep] pass', JSON.stringify(summary));
            }
          })
          .catch((err) => {
            console.error('[backend-template-effects-sweep] failed', formatSafeError(err));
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
        await perDatabase('approval-claim-sweep', (pass) =>
          sweepStaleApprovalClaims({ db: pass.db, scope: pass.scope }),
        )
          .then((passes) => {
            for (const claim of passes.flat()) {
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
        await perDatabase('agent-run-stale-sweep', (pass) => sweepStaleRuns({ db: pass.db, scope: pass.scope }))
          .then((passes) => {
            for (const run of passes.flat()) {
              console.warn(
                '[agent-run-stale-sweep] quarantined abandoned run',
                JSON.stringify({ runId: run.runId, siteId: run.siteId, goalId: run.goalId }),
              );
            }
          })
          .catch((err) => {
            console.error('[agent-run-stale-sweep] failed', formatSafeError(err));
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
        await perDatabase('agent-question-sweep', (pass) => sweepExpiredQuestions({ db: pass.db, scope: pass.scope }))
          .then((passes) => {
            for (const question of passes.flat()) {
              console.warn('[agent-question-sweep] question expired', JSON.stringify(question));
            }
          })
          .catch((err) => {
            console.error('[agent-question-sweep] failed', formatSafeError(err));
          });
      },
      lockOpts,
    ),
  );

  // ── Approval deadline ──────────────────────────────────────────────────────
  //
  // Closes approvals nobody decided in time and fails the runs that waited only
  // for them, so they stop counting as active. Guarded conditional updates; an
  // overdue approval cannot be approved even before this runs.
  const { sweepExpiredApprovals } = await import('./services/approval-claim-sweeper');
  const { emitAgentNotification } = await import('./modules/notifications/agent-notifications');
  approvalExpiryTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'approval-expiry-sweep',
      240_000,
      async () => {
        await perDatabase('approval-expiry-sweep', (pass) =>
          sweepExpiredApprovals({
            db: pass.db,
            scope: pass.scope,
            notify: (siteId, input) =>
              emitAgentNotification({ db: pass.db, siteId, env: process.env as Record<string, string | undefined> }, input),
          }),
        )
          .then((passes) => {
            for (const approval of passes.flat()) {
              console.warn('[approval-expiry-sweep] approval expired', JSON.stringify(approval));
            }
          })
          .catch((err) => {
            console.error('[approval-expiry-sweep] failed', formatSafeError(err));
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
  const { registerSchedulerWorker, runSchedulerTick, sweepRetention } = await import(
    './services/scheduler-worker'
  );
  const schedulerDeps = {
    db: rotatorDb,
    queue: runtime.queue,
    // Retention removes documents from the engine, when a host is configured.
    search: process.env.MEILISEARCH_HOST ? runtime.search : undefined,
    tenantGate,
  };
  registerSchedulerWorker(schedulerDeps);
  schedulerTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'content-scheduler',
      50_000,
      async () => {
        await perDatabase('content-scheduler', (pass) =>
          runSchedulerTick({ ...schedulerDeps, db: pass.db, scope: pass.scope }),
        ).catch((err) => {
          console.error('[content-scheduler] tick failed', formatSafeError(err));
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
        await perDatabase('retention-sweep', (pass) =>
          sweepRetention({ ...schedulerDeps, db: pass.db, scope: pass.scope }),
        ).catch((err) => {
          console.error('[retention-sweep] failed', formatSafeError(err));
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
        await perDatabase('revision-retention', (pass) =>
          sweepRevisionRetention({ db: pass.db, scope: pass.scope, tenantGate }),
        ).catch((err) => {
          console.error('[revision-retention] failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // Video pipeline backstop (#871): submits queued videos (after a scan, a
  // retryable provider error or a lost background task), polls processing
  // ones whose webhook never came, and times out the stuck. Idle when no
  // VIDEO_PROVIDER is configured.
  const { sweepVideos } = await import('./modules/video/sweeper');
  videoSweepTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'video-sweep',
      270_000,
      async () => {
        await perDatabase('video-sweep', (pass) =>
          sweepVideos({ db: pass.db, env: process.env as Record<string, unknown>, scope: pass.scope }),
        ).catch((err) => {
          console.error('[video-sweep] failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );
  // Pending-scan sweeper (#707, B222): a malware scan runs after the upload
  // response; if the process died mid-scan the file stays `pending` (never
  // served). Every five minutes, re-scan files pending for over ten minutes.
  const { sweepPendingScans } = await import('./modules/malware-scan/sweeper');
  malwareScanSweepTask = cron.schedule(
    '*/5 * * * *',
    leaderLockedCallback(
      'malware-scan-sweep',
      270_000,
      async () => {
        await perDatabase('malware-scan-sweep', (pass) =>
          sweepPendingScans({
            db: pass.db,
            storage: runtime.storage,
            clamd: runtime.clamd,
            env: process.env as Record<string, unknown>,
            scope: pass.scope,
          }),
        ).catch((err) => {
          console.error('[malware-scan-sweep] failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // Expired resumable uploads (#704, TUS expiration): abort sessions idle for
  // 24h and drop their multipart parts. Hourly at :41.
  const { sweepExpiredUploads } = await import('./services/files/tus/expiry');
  uploadExpiryTask = cron.schedule(
    '41 * * * *',
    leaderLockedCallback(
      'upload-expiry',
      3_300_000,
      async () => {
        await perDatabase('upload-expiry', (pass) =>
          sweepExpiredUploads({ db: pass.db, storage: runtime.storage, scope: pass.scope }),
        ).catch((err) => {
          console.error('[upload-expiry] failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // Field co-editing retention (#854): removes co-edit documents whose field
  // or content version is gone, and drops the history of idle ones. Hourly at :29.
  const { sweepCoEditRetention } = await import('./services/coedit-retention');
  coeditRetentionTask = cron.schedule(
    '29 * * * *',
    leaderLockedCallback(
      'coedit-retention',
      3_300_000,
      async () => {
        await perDatabase('coedit-retention', (pass) => sweepCoEditRetention({ db: pass.db, scope: pass.scope }))
          .then((summaries) => {
            for (const summary of summaries) {
              if (summary.expired > 0 || summary.reseeded > 0 || summary.purged > 0) console.log('[coedit-retention] pass', JSON.stringify(summary));
            }
          })
          .catch((err) => {
            console.error('[coedit-retention] failed', formatSafeError(err));
          });
      },
      lockOpts,
    ),
  );

  // Flow and AI chat runs whose worker died (B166): closed as errors, never run
  // again. Hourly at :51.
  const { sweepInterruptedFlowRuns } = await import('./services/flow-run-service');
  flowRunSweepTask = cron.schedule(
    '51 * * * *',
    leaderLockedCallback(
      'flow-run-sweep',
      3_300_000,
      async () => {
        await perDatabase('flow-run-sweep', (pass) =>
          sweepInterruptedFlowRuns({ db: pass.db, env: process.env, scope: pass.scope }),
        ).catch((err) => {
          console.error('[flow-run-sweep] failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // Per-site account filters (#1183): builds, rebuilds and syncs them. Hourly at
  // :37; returns at once unless LUMIBASE_ACCOUNT_FILTER=true.
  const { sweepAccountFilters } = await import('./modules/account-filter/sweep');
  accountFilterTask = cron.schedule(
    '37 * * * *',
    leaderLockedCallback(
      'account-filter',
      3_300_000,
      async () => {
        await perDatabase('account-filter', (pass) =>
          sweepAccountFilters({ db: pass.db, runtime, env: process.env, scope: pass.scope }),
        )
          .then((summaries) => {
            for (const summary of summaries) {
              if (summary.rebuilt > 0 || summary.failed > 0) console.log('[account-filter] pass', JSON.stringify(summary));
            }
          })
          .catch((err) => {
            console.error('[account-filter] failed', formatSafeError(err));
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
  const importDeps = {
    db: rotatorDb,
    config: resolveImportConfig(process.env as Record<string, string | undefined>),
    realtime: runtime.realtime,
    env: process.env as Record<string, unknown>,
    tenantGate,
  };
  importTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'import-resume',
      55_000,
      async () => {
        await perDatabase('import-resume', (pass) =>
          runImportTick({ ...importDeps, db: pass.db }, { budgetMs: 50_000, scope: pass.scope }),
        ).catch((err) => {
          console.error('[import] tick failed', formatSafeError(err));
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
        await perDatabase('locale-generation-resume', (pass) =>
          runLocaleJobTick({ ...localeJobDeps(pass.db, process.env as unknown as Bindings, runtime.cache), tenantGate }, {
            budgetMs: 50_000,
            scope: pass.scope,
          }),
        ).catch((err) => {
          console.error('[locale-generation] tick failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // ── Content Environments fork (#853) ────────────────────────────────────
  // Same shape as imports: POST /environments drives the first steps; this
  // tick resumes forks whose lease expired. Gated data-side: a fork row only
  // exists once the `content-environments` release flag let a site create it.
  const { runEnvironmentForkTick } = await import('./services/environments/fork');
  const { environmentLimitsFromEnv } = await import('./services/environments/limits');
  environmentForkTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'environment-fork-resume',
      55_000,
      async () => {
        await perDatabase('environments', async (pass) =>
          runEnvironmentForkTick(
            { db: pass.db, keyProvider: runtime.keys, encryptionKey: process.env.ENCRYPTION_KEY },
            {
              budgetMs: 50_000,
              limits: environmentLimitsFromEnv(process.env as unknown as EnvironmentLimitsEnv),
              cache: runtime.cache,
              env: process.env as Record<string, unknown>,
              scope: await openSiteScope(tenantGate, 'write', rotatorDb, pass.scope),
            },
          ),
        ).catch((err) => {
          console.error('[environments] fork tick failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // ── Members (epic #672) ─────────────────────────────────────────────────
  // Newsletter batches (resume after the creating request), segment-triggered
  // sequence enrolment, due sequence steps and DKIM rotation. Leader-locked:
  // every unit of work is also claimed with a row lease, so a second process
  // could not double-send, but one runner keeps the per-minute budget honest.
  const { runMembersTick, membersTickDeps } = await import('./modules/members/tick');
  membersTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'members-tick',
      55_000,
      async () => {
        await perDatabase('members', async (pass) =>
          runMembersTick(
            {
              ...membersTickDeps(pass.db, process.env as unknown as Bindings, runtime.keys),
              scope: await openSiteScope(tenantGate, 'write', rotatorDb, pass.scope),
            },
            { budgetMs: 50_000 },
          ),
        ).catch((err) => {
          console.error('[members] tick failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // Forms (#922): submissions whose request could not finish routing, and due
  // email retries. Each row is also claimed with a lease.
  const { sweepFormRouting } = await import('./modules/forms/routing');
  const { EmailService: FormEmailService } = await import('./services/email/email-service');
  const { notifyHourlyLimit } = await import('./modules/forms/limits');
  const formEmail = FormEmailService.fromEnv(process.env as unknown as Bindings);
  const { notifyMailsPerDay } = await import('./modules/forms/notify-policy');
  const formNotifyLimit = notifyHourlyLimit(process.env as unknown as Bindings);
  const formNotifyBudget = notifyMailsPerDay(process.env);
  formRoutingTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'form-routing',
      55_000,
      async () => {
        await perDatabase('form-routing', (pass) =>
          sweepFormRouting({ tenantGate, db: pass.db, systemDb: rotatorDb, emailService: formEmail, queue: runtime.queue, cache: runtime.cache, rateLimiter: runtime.rateLimiter, notifyHourlyLimit: formNotifyLimit, notifyMailsPerDay: formNotifyBudget, scope: pass.scope }, { budgetMs: 50_000 }),
        ).catch((err) => {
          console.error('[forms] routing tick failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // ActivityPub (#724): publish item changes to the Fediverse and deliver
  // signed activities. Leader-locked; deliveries are also claimed with a lease.
  const { runActivityPubTick } = await import('./modules/activitypub/federation');
  activityPubTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'activitypub-tick',
      55_000,
      async () => {
        await perDatabase('activitypub', async (pass) =>
          runActivityPubTick({
            db: pass.db,
            keys: runtime.keys,
            budgetMs: 45_000,
            scope: await openSiteScope(tenantGate, 'write', rotatorDb, pass.scope),
          }),
        ).catch((err) => {
          console.error('[activitypub] tick failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // ── Release manifest pull (#897) ────────────────────────────────────────
  // Opt-in (LUMIBASE_RELEASE_MANIFEST_URL). Once at start, then a minute tick
  // that pulls only when LUMIBASE_RELEASE_MANIFEST_REFRESH_S has passed since
  // the last attempt by any replica — so an idle instance still picks up a
  // new manifest without waiting for a request to evaluate flags. A failed
  // pull keeps the accepted manifest; nothing here can turn a feature off.
  const { releaseEnvFromRecord, runScheduledReleasePull } = await import('./modules/release-flags/service');
  const releasePullDeps = () => ({
    systemDb: rotatorDb,
    env: releaseEnvFromRecord(process.env),
    cache: runtime.cache,
  });
  if (releasePullDeps().env.LUMIBASE_RELEASE_MANIFEST_URL) {
    // Not awaited: an unreachable release server must not delay the start
    // (the fetch has its own 5 s timeout).
    void runScheduledReleasePull(releasePullDeps()).then((result) => {
      if (result.status === 'pulled') {
        console.log('[release-flags] startup pull', JSON.stringify(result.outcome));
      }
    });
    releasePullTask = cron.schedule(
      '* * * * *',
      leaderLockedCallback(
        'release-manifest-pull',
        50_000,
        async () => {
          await runScheduledReleasePull(releasePullDeps());
        },
        lockOpts,
      ),
    );
  }

  const { runGoalDispatchTick, GOAL_DISPATCH_TICK_BUDGET_MS } = await import('./services/goal-dispatch-service');
  // `runtime` admits each dispatched run through the `agent.runs` entitlement.
  const goalDispatchDeps = { db: rotatorDb, queue: runtime.queue, tenantGate, runtime };
  goalDispatchTask = cron.schedule(
    '* * * * *',
    leaderLockedCallback(
      'goal-dispatch',
      50_000,
      async () => {
        // ONE deadline for the whole tick, shared by every database pass: a
        // budget per pass added up past the 50 s leader lock with N databases.
        const deadline = Date.now() + GOAL_DISPATCH_TICK_BUDGET_MS;
        await perDatabase('goal-dispatch', (pass) =>
          runGoalDispatchTick({ ...goalDispatchDeps, db: pass.db, scope: pass.scope, deadline }),
        )
          .then((summaries) => {
            for (const summary of summaries) {
              if (summary.dispatched > 0 || summary.blocked > 0 || summary.completed > 0) {
                console.log('[goal-dispatch] pass', JSON.stringify(summary));
              }
            }
          })
          .catch((err) => {
            console.error('[goal-dispatch] tick failed', formatSafeError(err));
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
  const { registerStatusPoller, sweepAllSites } = await import('./services/deployment/status-poller');
  const deployPollerDeps = { db: rotatorDb, keys: runtime.keys, queue: runtime.queue, tenantGate };
  registerStatusPoller(deployPollerDeps);
  deploymentPollTask = cron.schedule(
    '*/30 * * * * *',
    leaderLockedCallback(
      'deployment-poll',
      25_000,
      async () => {
        await perDatabase('deployment-poll', (pass) =>
          sweepAllSites({ ...deployPollerDeps, db: pass.db, scope: pass.scope }),
        ).catch((err) => {
          console.error('[deployment-poll] sweep failed', formatSafeError(err));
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
        await perDatabase('flow-schedule', (pass) =>
          runDueScheduledFlows({ db: pass.db, queue: runtime.queue, scope: pass.scope, tenantGate }),
        ).catch((err) => {
          console.error('[flow-schedule] tick failed', formatSafeError(err));
        });
      },
      lockOpts,
    ),
  );

  // ── Envelope migration consumer (regulated-content-readiness task 3.6) ──
  //
  // Drains background migrations enqueued when an operator toggles
  // `encryption.envelope`. Batched, resumable, idempotent — safe to re-run.
  const { registerEnvelopeMigrationWorker } = await import('./services/envelope-migration-worker');
  registerEnvelopeMigrationWorker({ db: rotatorDb, keyProvider: runtime.keys, queue: runtime.queue, tenantGate });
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
    templateEffectsSweepTask?.stop();
    claimSweepTask?.stop();
    staleRunSweepTask?.stop();
    questionSweepTask?.stop();
    approvalExpiryTask?.stop();
    schedulerTask?.stop();
    retentionTask?.stop();
    revisionRetentionTask?.stop();
    uploadExpiryTask?.stop();
    coeditRetentionTask?.stop();
    flowRunSweepTask?.stop();
    accountFilterTask?.stop();
    videoSweepTask?.stop();
    malwareScanSweepTask?.stop();
    deploymentPollTask?.stop();
    flowScheduleTask?.stop();
    goalDispatchTask?.stop();
    importTask?.stop();
    localeJobTask?.stop();
    environmentForkTask?.stop();
    membersTask?.stop();
    formRoutingTask?.stop();
    activityPubTask?.stop();
    releasePullTask?.stop();
    extensionDevClient?.stop();
    if (runHttp) {
      pressureLimiter.stop();
    }
    if (loadGuardTimer) {
      clearInterval(loadGuardTimer);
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
        await getSharedRealtimeHub().detachTransport();
      } catch (err) {
        console.error('[lumibase-cms] Error closing realtime transport:', formatSafeError(err));
      }
      try {
        await runtime.database.close();
      } catch (err) {
        console.error('[lumibase-cms] Error closing database connection:', formatSafeError(err));
      }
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
