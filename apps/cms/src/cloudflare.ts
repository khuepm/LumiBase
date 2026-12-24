/**
 * Cloudflare Workers entrypoint.
 *
 * This file is used as `main` in wrangler.toml for Cloudflare deployments.
 * It exports the Worker's `ExportedHandler` (HTTP `fetch` + scheduled cron
 * `scheduled`) AND the Durable Object classes that Wrangler needs to register
 * (via class_name in wrangler.toml).
 *
 * IMPORTANT: Do NOT import this file from serve.ts or any Node.js code path.
 * `site-room.ts` imports `cloudflare:workers` which is unavailable in Node.js
 * and will crash the Docker build.
 *
 * Build targets:
 *   - Cloudflare Workers: wrangler deploy (uses this file via wrangler.toml)
 *   - Docker / Node.js:   esbuild src/serve.ts → dist/serve.js (index.ts, no SiteRoom)
 */

import type { EnvironmentLimitsEnv } from './services/environments/limits';
import * as Sentry from '@sentry/cloudflare';
import { createCloudflareRuntime } from '@lumibase/runtime';
import app from './index';
import { FIVE_MINUTE_SWEEPS, HOURLY_SWEEPS, MINUTE_SWEEPS, perDatabase, runWorkerSweeps } from './cloudflare-cron-parity';
import { attachSiteDatabases } from './platform/database';
import { processCloudflareQueue } from './cloudflare-queue';
import { memoisedSiteWorkGate, openSiteScope, siteWorkGate } from './platform/tenant-state';
import { createCloudflareSystemDb } from './cloudflare-system-db';
import type { Bindings } from './env';
import { runScheduledRotation } from './modules/audit/scheduled';
import { runScheduledRefreshTokenPrune } from './services/auth/refresh-token';
import { runScheduledReviewRunPurge } from './services/review-run-retention';
import { runScheduledTelemetry } from './modules/activation/telemetry';
import { resolveBuildMetadata } from './routes/system';
import { runScheduledPageviewFlush } from './modules/pageviews/scheduled';
import { resolveSentryOptions } from './observability/sentry';
import { withWorkerRuntimeDefault } from './worker-runtime-default';
import { pickReleaseEnv, rememberReleaseEnv } from './modules/release-flags/gate';
import { isPlatformSeamRegistered } from './platform/registry';
import { warnUnroutedDatabasePaths } from './platform/routing-coverage';

/** The control-plane-only warning is logged once per isolate (#1110). */
let unroutedCronWarned = false;

// ── Default export: ExportedHandler (fetch + scheduled) ─────────────────────
//
// Previously this file did `export { default } from './index'`, exporting the
// Hono `app` directly — which only carries a `fetch` handler. Cloudflare Cron
// Triggers invoke a Worker's `scheduled(controller, env, ctx)` handler (NOT
// `fetch`), so to support the audit-rotation cron (admin-setup-wizard task
// 11.4; Req 15.5; design §10.2 — cron `0 * * * *`) the default export is now an
// `ExportedHandler` object exposing BOTH:
//   • `fetch`     — delegates to the Hono app unchanged (the HTTP request path
//                   is byte-for-byte identical to before).
//   • `scheduled` — the WORKERS half of the runtime-split rotation. Self-hosted
//                   Node uses `node-cron` in serve.ts; Workers uses this Cron
//                   Trigger handler. node-cron is intentionally NOT imported
//                   here so it never leaks into the Workers bundle.
// ── Sentry wrapper ──────────────────────────────────────────────────────────
//
// `withSentry` wraps the ExportedHandler so unhandled errors in BOTH `fetch`
// and `scheduled` are captured, with tracing + structured logs. Options are
// resolved per-request from `env` (the Worker has no `process.env`); when
// `SENTRY_DSN` is unset the DSN is empty and Sentry is a no-op — so dev/test
// stay clean. The Node/Docker entry (`serve.ts`) is intentionally untouched:
// `@sentry/cloudflare` only runs on the Workers isolate.
//
// `nodejs_compat` is already set in wrangler.toml, satisfying the SDK's
// AsyncLocalStorage requirement.
export default Sentry.withSentry(
  (env: Bindings) => resolveSentryOptions(env),
  {
  // Routes by `batch.queue` to the agent-runs, flow-runs and flow-events consumers.
  // Each handler remembers the release-flag variables first: code that runs
  // outside a request (queue consumers, sweeps) reads the release gate from
  // them, and the Worker has no `process.env` to fall back to (#896).
  // (`processCloudflareQueue` remembers them itself.)
  queue: processCloudflareQueue,

  fetch: (request: Request, env: Bindings, ctx: ExecutionContext) => {
    rememberReleaseEnv(pickReleaseEnv(env));
    return app.fetch(request, withWorkerRuntimeDefault(env), ctx);
  },

  /**
   * Cloudflare Cron Trigger handler (design §10.2). Fires on the
   * `[triggers] crons` schedule in wrangler.toml (minute, 5-minute, hourly).
   *
   * Builds a Drizzle client on the SYSTEM connection (`HYPERDRIVE_SYSTEM`,
   * else `HYPERDRIVE` while `LUMIBASE_DB_RLS` is off — B130): the sweeps
   * below cross sites with no site scope — and runs the shared
   * `runScheduledRotation`, wrapped in `ctx.waitUntil` so the isolate stays
   * alive until the prune completes.
   *
   * Never throws: `runScheduledRotation` is best-effort, and the missing-
   * binding branch logs + returns rather than raising, so a misconfigured
   * cron can't surface as a Worker error.
   */
  async scheduled(
    controller: ScheduledController,
    env: Bindings,
    ctx: ExecutionContext,
  ): Promise<void> {
    rememberReleaseEnv(pickReleaseEnv(env));
    const system = createCloudflareSystemDb(env);
    if (!system.db) {
      console.error(`[lumibase-cms] scheduled work skipped: ${system.error}`);
      return;
    }
    // No startup hook on Workers: say once per isolate what stays on the
    // default database with a resolver registered (#1110).
    if (!unroutedCronWarned) {
      unroutedCronWarned = warnUnroutedDatabasePaths({
        registered: isPlatformSeamRegistered('database'),
        runtime: 'cloudflare',
      });
    }
    const db = system.db;

    // Three triggers share this handler (wrangler [triggers] crons):
    //   "* * * * *"    → the minute sweeps Docker runs on node-cron (B131):
    //                    content scheduler (incl. schedule flows, B118), goal
    //                    dispatch, deployment poll, CDC backstop, plus the
    //                    import resume tick (#726); only those
    //   "*/5 * * * *"  → pageview flush + stale-claim/run sweeps + veto commits,
    //                    and the minute sweeps again for profiles with no
    //                    minute trigger (staging); overlap-safe, see
    //                    cloudflare-cron-parity.ts
    //   "0 * * * *"    → the 5-minute work plus audit rotation, refresh-token
    //                    prune, review-run purge and retention (top of the hour)
    // `controller.cron` names the schedule that fired; branch so the minute
    // tick doesn't run the 5-minute work and the hourly work doesn't run 12×
    // per hour.
    const runtime = createCloudflareRuntime(env as unknown as Record<string, unknown>);
    // Per-site database (#1110): every sweep below runs once per database
    // (`perDatabase`), the handles built for this invocation's runtime. No
    // resolver registered: one pass on `db`, unscoped, as before.
    attachSiteDatabases({ db, runtime, env: env as unknown as Record<string, unknown> });

    // Tenant state gate (platform extension point): allows everything, without
    // a lookup, unless a deployment entry registered a guard.
    // One scheduled invocation: each site is asked about once per kind.
    const tenantGate = memoisedSiteWorkGate(siteWorkGate({ runtime, db }));
    const sweepDeps = { db, runtime, env: env as unknown as Record<string, unknown>, tenantGate };
    // Release manifest pull (#897), on every trigger: it pulls only when the
    // refresh interval has passed since the last attempt by any isolate, so
    // overlapping triggers do not multiply requests. Opt-in, never throws.
    ctx.waitUntil(
      import('./modules/release-flags/service')
        .then(({ releaseEnvFromRecord, runScheduledReleasePull }) =>
          runScheduledReleasePull({
            systemDb: db,
            env: releaseEnvFromRecord(env as unknown as Record<string, unknown>),
            cache: runtime.cache,
          }),
        )
        .catch(() => console.error('[release-flags] scheduled pull failed')),
    );
    if (controller.cron === '* * * * *') {
      // The scheduler tick includes the schedule-flow sweep Docker's
      // `flow-schedule` cron runs; overlapping ticks enqueue each due flow once
      // (B132).
      ctx.waitUntil(runWorkerSweeps(MINUTE_SWEEPS, sweepDeps));
      // Resume background imports whose lease expired (#726). The guarded
      // claim on `lease_until` keeps overlapping ticks from double-processing.
      ctx.waitUntil(
        import('./services/import-service')
          .then(({ runImportTick, resolveImportConfig }) =>
            perDatabase('import', (pass) =>
              runImportTick(
                {
                  db: pass.db,
                  config: resolveImportConfig(env as unknown as Record<string, string | undefined>),
                  realtime: runtime.realtime,
                  env: env as unknown as Record<string, unknown>,
                  tenantGate,
                },
                { budgetMs: 25_000, scope: pass.scope },
              ), sweepDeps),
          )
          .catch(() => console.error('[import] tick failed')),
      );
      // Resume locale-generation jobs (#714), same lease guard as imports.
      ctx.waitUntil(
        Promise.all([import('./services/locale-generation-service'), import('./routes/locale-generation')])
          .then(([{ runLocaleJobTick }, { localeJobDeps }]) =>
            perDatabase('locale-generation', (pass) =>
              runLocaleJobTick({ ...localeJobDeps(pass.db, env as unknown as Bindings, runtime.cache), tenantGate }, {
                budgetMs: 25_000,
                scope: pass.scope,
              }), sweepDeps),
          )
          .catch(() => console.error('[locale-generation] tick failed')),
      );
      // Resume Content Environments forks (#853), same lease guard as imports.
      ctx.waitUntil(
        Promise.all([import('./services/environments/fork'), import('./services/environments/limits')])
          .then(([{ runEnvironmentForkTick }, { environmentLimitsFromEnv }]) =>
            perDatabase('environments', async (pass) =>
              runEnvironmentForkTick(
                { db: pass.db, keyProvider: runtime.keys, encryptionKey: (env as unknown as Bindings).ENCRYPTION_KEY },
                {
                  budgetMs: 25_000,
                  limits: environmentLimitsFromEnv(env as unknown as EnvironmentLimitsEnv),
                  cache: runtime.cache,
                  env: env as unknown as Record<string, unknown>,
                  scope: await openSiteScope(tenantGate, 'write', db, pass.scope),
                },
              ), sweepDeps),
          )
          .catch(() => console.error('[environments] fork tick failed')),
      );
      // Members (epic #672): newsletter batches, sequence steps, DKIM
      // rotation — every unit claimed with a row lease, so overlap is safe.
      ctx.waitUntil(
        import('./modules/members/tick')
          .then(({ runMembersTick, membersTickDeps }) =>
            perDatabase('members', async (pass) =>
              runMembersTick(
                { ...membersTickDeps(pass.db, env, runtime.keys), scope: await openSiteScope(tenantGate, 'write', db, pass.scope) },
                { budgetMs: 25_000 },
              ), sweepDeps),
          )
          .catch(() => console.error('[members] tick failed')),
      );
      // ActivityPub (#724): sync published items, deliver signed activities
      // (deliveries are claimed with a lease, so overlapping ticks are safe).
      ctx.waitUntil(
        import('./modules/activitypub/federation')
          .then(({ runActivityPubTick }) =>
            perDatabase('activitypub', async (pass) =>
              runActivityPubTick({
                db: pass.db,
                keys: runtime.keys,
                budgetMs: 25_000,
                scope: await openSiteScope(tenantGate, 'write', db, pass.scope),
              }), sweepDeps),
          )
          .catch(() => console.error('[activitypub] tick failed')),
      );
      return;
    }

    ctx.waitUntil(runWorkerSweeps({ ...MINUTE_SWEEPS, ...FIVE_MINUTE_SWEEPS }, sweepDeps));
    ctx.waitUntil(
      perDatabase('pageview-flush', (pass) => runScheduledPageviewFlush(pass.db, runtime, console, { scope: pass.scope }), sweepDeps)
        .catch(() => console.error('[pageview-flush] failed')),
    );

    // Abandoned approval claims (#453). A Worker eviction mid-execution leaves
    // the approval `deciding` — stuck, and filtered out of Mission Control's
    // pending inbox. Runs on the 5-minute tick like the pageview flush; the
    // sweep only ever quarantines claims past the staleness window, so
    // overlapping invocations and a live execution are both safe.
    ctx.waitUntil(
      import('./services/approval-claim-sweeper')
        .then(({ sweepStaleApprovalClaims }) =>
          perDatabase('approval-claim-sweep', (pass) => sweepStaleApprovalClaims({ db: pass.db, scope: pass.scope }), sweepDeps),
        )
        .then((passes) => {
          for (const claim of passes.flat()) {
            console.warn(
              '[approval-claim-sweep] quarantined abandoned claim',
              JSON.stringify(claim),
            );
          }
        })
        .catch((err: unknown) => {
          console.error(
            '[approval-claim-sweep] failed',
            err instanceof Error ? err.message : String(err),
          );
        }),
    );

    // Quarantine executions interrupted by a Worker eviction; never replay writes.
    ctx.waitUntil(
      import('./services/agent-run-service')
        .then(({ sweepStaleRuns }) =>
          perDatabase('agent-run-sweep', (pass) => sweepStaleRuns({ db: pass.db, scope: pass.scope }), sweepDeps),
        )
        .catch(() => console.error('[agent-run-sweep] failed')),
    );

    // askUser question timeout (#710): expire overdue questions and fail their
    // waiting runs (`question_timeout`). Same sweep as the Docker cron.
    ctx.waitUntil(
      import('./services/agent-question-service')
        .then(({ sweepExpiredQuestions }) =>
          perDatabase('agent-question-sweep', (pass) => sweepExpiredQuestions({ db: pass.db, scope: pass.scope }), sweepDeps),
        )
        .then((passes) => {
          for (const question of passes.flat()) {
            console.warn('[agent-question-sweep] question expired', JSON.stringify(question));
          }
        })
        .catch(() => console.error('[agent-question-sweep] failed')),
    );

    // Approval deadline: close approvals nobody decided in time and fail the
    // runs that waited only for them. Same sweep as the Docker cron.
    ctx.waitUntil(
      Promise.all([import('./services/approval-claim-sweeper'), import('./modules/notifications/agent-notifications')])
        .then(([{ sweepExpiredApprovals }, { emitAgentNotification }]) => {
          const bindings = env as unknown as Record<string, string | undefined>;
          const doNamespace = (env as unknown as Record<string, DurableObjectNamespace | undefined>)['SITE_ROOM'];
          return perDatabase(
            'approval-expiry-sweep',
            (pass) =>
              sweepExpiredApprovals({
                db: pass.db,
                scope: pass.scope,
                notify: (siteId, input) =>
                  emitAgentNotification({ db: pass.db, siteId, env: bindings, ...(doNamespace ? { doNamespace } : {}) }, input),
              }),
            sweepDeps,
          );
        })
        .then((passes) => {
          for (const approval of passes.flat()) {
            console.warn('[approval-expiry-sweep] approval expired', JSON.stringify(approval));
          }
        })
        .catch(() => console.error('[approval-expiry-sweep] failed')),
    );

    if (controller.cron === '0 * * * *') {
      ctx.waitUntil(
        perDatabase('audit-rotation', (pass) => runScheduledRotation(pass.db, console, { scope: pass.scope }), sweepDeps)
          .catch(() => console.error('[audit-rotation] failed')),
      );
      ctx.waitUntil(
        perDatabase('refresh-token-prune', (pass) => runScheduledRefreshTokenPrune(pass.db, { scope: pass.scope }), sweepDeps)
          .catch(() => console.error('[refresh-token-prune] failed')),
      );
      // Never-upgraded guest accounts past their lifetime (identity-global
      // `users`: one pass on the system connection, not per site).
      ctx.waitUntil(
        import('./modules/anonymous-auth/service')
          .then(({ runScheduledAnonymousCleanup }) => runScheduledAnonymousCleanup(db))
          .catch(() => console.error('[anonymous-cleanup] failed')),
      );
      // Unregistered presigned uploads older than a day (#993).
      ctx.waitUntil(
        import('./services/files/orphan-sweep')
          .then(({ runScheduledOrphanSweep }) =>
            perDatabase('orphan-sweep', (pass) =>
              runScheduledOrphanSweep({ db: pass.db, storage: runtime.storage, scope: pass.scope }), sweepDeps),
          )
          .catch(() => console.error('[orphan-sweep] failed')),
      );
      // Expired, closed-PR and orphaned PR preview sites (#352).
      ctx.waitUntil(
        import('./modules/git-integration/preview')
          .then(({ runScheduledPreviewSweep }) =>
            perDatabase('preview-sweep', (pass) => runScheduledPreviewSweep({ db: pass.db, scope: pass.scope }), sweepDeps),
          )
          .catch(() => console.error('[preview-sweep] failed')),
      );
      // Weekly "what went live" digest to site admins (#989).
      ctx.waitUntil(
        import('./modules/content-integrity/digest')
          .then(({ runWeeklyContentDigest }) =>
            perDatabase('content-digest', (pass) =>
              runWeeklyContentDigest({ db: pass.db, realtime: runtime.realtime, scope: pass.scope, tenantGate }), sweepDeps),
          )
          .catch(() => console.error('[content-digest] failed')),
      );
      ctx.waitUntil(
        perDatabase('review-run-purge', (pass) =>
          runScheduledReviewRunPurge(pass.db, env.DECISION_REVIEW_RETENTION_DAYS, console, { scope: pass.scope }), sweepDeps)
          .catch(() => console.error('[review-run-purge] failed')),
      );
      // Opt-in anonymous usage telemetry — same pass as the Docker hourly cron.
      // Counts the default database only (#1110: a report, not site work).
      // Off unless enabled AND an endpoint is set; then it is a no-op.
      ctx.waitUntil(
        runScheduledTelemetry({
          db,
          env: env as unknown as Record<string, string | undefined>,
          runtime: 'cloudflare',
          version: resolveBuildMetadata(env).version,
        }).then(() => undefined),
      );
      ctx.waitUntil(runWorkerSweeps(HOURLY_SWEEPS, sweepDeps));
    }
  },
  } satisfies ExportedHandler<Bindings>,
);

// Durable Object class — only bundled by Wrangler's CF bundler.
// Wrangler reads `class_name = "SiteRoom"` in wrangler.toml and expects
// this export to exist in the compiled worker bundle.
export { SiteRoom } from './realtime/site-room';
export { PageviewCounter } from './pageviews/counter-do';
export { MembershipFilter } from './membership-filter/filter-do';
