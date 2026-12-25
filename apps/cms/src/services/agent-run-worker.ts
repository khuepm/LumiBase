import type { Database } from '@lumibase/database';
import type { CacheProvider, KeyProvider, QueueProvider, RuntimeContext, SearchProvider } from '@lumibase/runtime';
import { queuedJobAllowed, type SiteWorkGate } from '../platform/tenant-state';
import { backgroundUsageSource, runWithUsageScope } from '../platform/usage';
import { siteExternalToolRegistry } from '../extensions/mcp-extension-tools';
import { AISecureHarness } from './ai-harness';
import { ExtensionsService } from './extensions-service';
import { AgentRunService, runErrorMessage } from './agent-run-service';
import {
  EffectiveCapabilityService,
  type AuthenticatedPrincipalRef,
} from './effective-capability-service';
import {
  resolvePrincipalCapabilities,
  type GovernedCapabilityResolution,
} from './governed-capabilities';
import { itemServiceForPrincipal, itemServiceForSystem } from './item-service-factory';
import { backgroundAiScope, resolveBudgetedConfiguredLLM } from './ai-provider-resolution';
import { generationBudgetForJob } from './generation-quota';
import { meterLLM, type LLMProviderEnv } from './llm-provider';
import { SchemaService } from './schema-service';
import { queuedFlowAccess } from './flow-agent-tools';
import { recordGoalDeferral } from './goal-deferral';
import {
  emitAgentNotification,
  type AgentNotificationKind,
} from '../modules/notifications/agent-notifications';
import { jobDbFor } from '../platform/database';
import { siteDoctorToolsForJob } from '../modules/site-doctor/tool-context';
import { featureLifecycleToolsForJob } from '../modules/feature-catalog/tool-context';

/**
 * Async agent run execution (Content OS task 3 / Req 3.2).
 *
 * `POST /api/v1/agent/goals` with `execution: 'async'` creates the goal and
 * a `queued` run, then enqueues this job on the `agent-runs` queue. The
 * worker picks it up outside the request runtime limit and drives the run
 * through the same harness codepath as synchronous execution — capability
 * checks, risk policy, budgets and audit all apply identically.
 */

export const AGENT_RUNS_QUEUE = 'agent-runs';

export interface AgentRunJobPayload {
  requestId?: string;
  siteId: string;
  goalId: string;
  runId: string;
  skillName: string;
  arguments: Record<string, unknown>;
  /**
   * @deprecated Since #472 this is a compatibility field for jobs enqueued
   * before `principal` existed. A capability snapshot stays valid for as long as
   * the job sits in the queue, so a role change or a revoked key would not take
   * effect until the run finally executed. New enqueues send `principal` and the
   * worker re-resolves at pickup.
   */
  capabilities?: string[];
  /**
   * Server-issued principal reference. Carries no capabilities on purpose — the
   * worker resolves them from current database state when the job is picked up.
   */
  principal?: AuthenticatedPrincipalRef | null;
  userId?: string | null;
  contextMessage?: string;
  /**
   * Governance envelope for reconciler-originated work (#455).
   *
   * A reconciler run has no human principal — it is authorised by the intent
   * that declared the rule. These fields are what makes that authorisation
   * auditable and enforceable at pickup rather than implied:
   *
   * - `origin` keeps backpressure able to pause reconciler work only (Req 9.4).
   * - `intentId` scopes write budgets to the governing intent.
   * - `driftFingerprint` ties the run back to the exact violation it repairs.
   * - `autonomyCap` is the intent's ceiling; the resolver takes min(cap, grant).
   * - `agentRole` is the capability boundary, re-read at pickup (see
   *   {@link resolveWorkerCapabilities}) so disabling a role stops queued work.
   */
  origin?: string;
  intentId?: string | null;
  driftFingerprint?: string | null;
  autonomyCap?: number | null;
  agentRole?: string | null;
  /**
   * Run budget, read by the harness as `envelope.budget`. The per-intent
   * `maxWritesPerMinute` limit lives here: without it in the payload the limit is
   * stored on the intent and consulted nowhere, so a reconciler run would write
   * at an unlimited rate while the intent claimed a cap.
   */
  budget?: Record<string, unknown>;
}

export interface AgentRunWorkerDeps {
  db: Database;
  /** The instance's own database when `db` is a site's; set by `processAgentRunJob`. */
  systemDb?: Database;
  /** Tenant state gate (`platform/tenant-state.ts`); ungated when absent. */
  tenantGate?: SiteWorkGate;
  cache?: CacheProvider;
  search?: SearchProvider;
  queue?: QueueProvider;
  /**
   * KeyProvider for skills that decrypt stored provider secrets (deployment
   * targets). Without it the harness fails those skills with
   * `DEPLOYMENTS_NOT_CONFIGURED`, so a queued run must receive the same
   * provider the request path gets from `c.get('runtime').keys`.
   */
  keys?: KeyProvider;
  env: LLMProviderEnv & Record<string, string | undefined>;
  /**
   * Keeps a best-effort side task (a Web Push send) alive past the job on
   * runtimes that end the invocation when the handler returns — the Worker
   * queue consumer passes `ExecutionContext.waitUntil`. Without it the worker
   * awaits the sends itself before the job settles.
   */
  waitUntil?: (promise: Promise<unknown>) => void;
  /**
   * Full runtime, for the usage emitter seam: a job runs in its own usage
   * scope (model tokens, the run itself) drained when the job settles. Absent,
   * the job reports no usage.
   */
  runtime?: RuntimeContext;
}

/**
 * Notification kinds a queued run may emit (#710 review). A queued run parks
 * on an approval or an `askUser` question and someone has to be told; those
 * reach a person the way request-path runs do. Run succeeded/failed, incident,
 * veto-window and goal events stay silent from the worker, as they were before
 * the worker had a notifier — every queued run pushing its lifecycle to every
 * subscriber of the site would be noise.
 */
const WORKER_NOTIFICATION_KINDS: ReadonlySet<AgentNotificationKind> = new Set(['approval', 'question']);

/**
 * Resolves the capabilities a queued run executes with.
 *
 * Prefers the persisted principal reference and re-reads the grant from the
 * database. Falls back to the deprecated `capabilities` snapshot only for jobs
 * that predate `principal`; a job carrying neither resolves to no capabilities,
 * which the harness then denies.
 */
async function resolveWorkerCapabilities(
  deps: AgentRunWorkerDeps,
  payload: AgentRunJobPayload,
): Promise<GovernedCapabilityResolution> {
  if (payload.principal) {
    const service = new EffectiveCapabilityService({
      db: deps.db,
      siteId: payload.siteId,
      ...(deps.cache ? { cache: deps.cache } : {}),
      ...(deps.env.LUMIBASE_ENV ? { environment: deps.env.LUMIBASE_ENV } : {}),
    });
    return resolvePrincipalCapabilities(service, payload.principal);
  }

  // Reconciler-originated work (#455) has no human principal: the intent that
  // declared the rule is the authority, and the agent role is the capability
  // boundary. Resolving it HERE rather than trusting an enqueue-time snapshot is
  // what lets an operator disable the role and stop work already in the queue.
  // `AgentRoleService.effectiveCapabilities` returns [] for an unknown or
  // disabled role, which the harness then denies — fail closed, not fail open.
  if (payload.agentRole) {
    const { AgentRoleService } = await import('./agent-role-service');
    const roles = new AgentRoleService({ db: deps.db, siteId: payload.siteId });
    // The role library is seeded lazily, and until now the only thing that
    // triggered it was `list()` from the Studio roles page. A site where nobody
    // had opened that page had an empty `agent_roles` table, so every
    // reconciler run resolved to zero capabilities and failed
    // `capabilities_denied` — a background path silently gated on someone having
    // visited a UI. Seeding here makes the worker self-sufficient.
    await roles.ensureSeeded();
    // Grant `*` means "whatever the role allows": the role library is the
    // ceiling for agent work, and widening it is a human decision in Studio.
    const capabilities = await roles.effectiveCapabilities(payload.agentRole, ['*']);
    if (capabilities.length === 0) {
      return {
        allowed: false,
        capabilities: [],
        controlPlaneAdmin: false,
        callerClass: 'standard',
        code: 'PRINCIPAL_UNRESOLVED',
        message: `Agent role "${payload.agentRole}" is unknown or disabled; the run has no capabilities.`,
      };
    }
    return { allowed: true, capabilities, controlPlaneAdmin: false, callerClass: 'standard' };
  }

  return {
    allowed: true,
    capabilities: payload.capabilities ?? [],
    controlPlaneAdmin: false,
    callerClass: 'standard',
  };
}

/**
 * Denials that mean "not now", not "no".
 *
 * The write-rate budget and the load guard deliberately do not fail a run: the
 * design is that the caller retries when quota or headroom returns. On the
 * synchronous path the caller is a human who can retry. On the queue path there is
 * no caller, and the run had already been moved to `running` by the claim — so
 * it stayed `running` forever, and a dispatcher that treats a live run as
 * "in flight" would skip its goal on every later pass. A deferral silently became
 * a permanently stuck goal, which is the exact failure mode #455 exists to remove.
 *
 * Settling these as `cancelled` with `stopReason: 'deferred'` makes the run
 * terminal, so dispatch can re-issue the phase, and keeps them out of the
 * repeated-failure dead-letter path — three deferrals are not three failures.
 */
const DEFERRAL_MARKERS = ['write_budget_exceeded', 'load_guard', 'backpressure'];

export const DEFERRED_STOP_REASON = 'deferred';

async function settleDeferralIfAny(
  runService: AgentRunService,
  runId: string,
  result: { status: string; message?: string } | undefined,
  reconcilerGoal?: { db: Database; siteId: string; goalId: string },
): Promise<void> {
  if (!result || result.status !== 'denied') return;
  const message = result.message ?? '';
  if (!DEFERRAL_MARKERS.some((marker) => message.includes(marker))) return;
  // The harness settles a write-budget denial itself (so the synchronous paths
  // do not leave a `running` run behind); then this is a no-op and the run is
  // already the deferral to record.
  const settled = (await runService.cancelRun(runId, DEFERRED_STOP_REASON))
    ?? (await runService.getRun(runId).then((run) =>
      run?.status === 'cancelled' && (run.metrics as Record<string, unknown> | null)?.['stopReason'] === DEFERRED_STOP_REASON ? run : null));
  // Stamp the backoff on the goal now, so the dispatch query filters it out in
  // SQL until it may run again (goal-deferral.ts). Best-effort: without the
  // stamp the dispatcher computes the same wait on its next look.
  if (settled && reconcilerGoal) {
    await recordGoalDeferral(reconcilerGoal.db, reconcilerGoal.siteId, reconcilerGoal.goalId).catch(() => undefined);
  }
}

/**
 * Executes one queued agent run. Cancellation between enqueue and pickup is
 * honoured (the run stays `cancelled`, nothing executes — Req 3.5). The
 * harness itself transitions the run to `awaiting_approval`, `waiting_user`
 * (an `askUser` question, #710), `succeeded`, or `failed`. A parked run returns
 * here immediately: waiting on a human never holds this worker.
 */
export async function processAgentRunJob(
  deps: AgentRunWorkerDeps,
  payload: AgentRunJobPayload,
): Promise<void> {
  // Before the claim: a run skipped here stays `queued` and is quarantined by
  // the stale-run sweep, like any run whose job was lost.
  if (!(await queuedJobAllowed(deps.tenantGate, AGENT_RUNS_QUEUE, payload.siteId, 'write'))) return;
  // Before anything reads or claims the run: the site's own database, or a
  // rejection the queue retries. Never the default database by fallback.
  const db = await jobDbFor(deps.db, payload.siteId);
  if (db !== deps.db) deps = { ...deps, db, systemDb: deps.db };
  if (!deps.runtime) return executeAgentRunJob(deps, payload);
  const source = backgroundUsageSource({ runtime: deps.runtime, db: deps.db, siteId: payload.siteId });
  return runWithUsageScope(source, () => executeAgentRunJob(deps, payload));
}

async function executeAgentRunJob(
  deps: AgentRunWorkerDeps,
  payload: AgentRunJobPayload,
): Promise<void> {
  const runService = new AgentRunService(deps.db, payload.siteId, deps.queue);

  // Exclusive claim, not a status check (#455 F3). At-least-once delivery means
  // this function can run twice for one job, concurrently; the conditional UPDATE
  // inside `claimQueuedRun` is what makes the second one a no-op instead of a
  // second execution. It also skips a run cancelled while queued, and a run parked
  // at `awaiting_approval` — resuming that belongs to the approval flow, and a
  // redelivery doing it is how a duplicate pending approval appeared.
  const started = await runService.claimQueuedRun(payload.runId);
  if (!started) {
    return;
  }

  // The agent identity is read from the persisted run, not the payload. The
  // harness keys the kill switch and the autonomy grant on `agentName`; without
  // it both fell back to `lumibase-copilot`, so a frozen or L0-capped translator
  // still drafted from the queue. The row is authoritative for jobs enqueued
  // before this field was threaded through, and for the async `/agent` route,
  // whose payload never carried `assigneeAgent`.
  const persistedRun = await runService.getRun(payload.runId);
  const agentName = persistedRun?.agentName ?? payload.agentRole ?? undefined;
  // Older async producers stored the budget but omitted it from the job (B92).
  const savedBudget = persistedRun?.budget;
  const budget = payload.budget ?? (
    savedBudget && typeof savedBudget === 'object' && !Array.isArray(savedBudget)
      ? savedBudget as Record<string, unknown>
      : undefined
  );

  const schemaService = new SchemaService({
    db: deps.db,
    siteId: payload.siteId,
    cache: deps.cache,
  });

  // Capabilities are resolved HERE, not at enqueue (#472). A queued job can sit
  // for minutes; re-reading the grant at pickup is what makes a revoked API key
  // or a demoted user take effect on work that was already accepted.
  const capabilities = await resolveWorkerCapabilities(deps, payload);
  if (!capabilities.allowed) {
    await runService.failRun(
      payload.runId,
      capabilities.message ?? 'Capability resolution denied',
      { stopReason: 'capabilities_denied', code: capabilities.code },
    );
    return;
  }

  // ItemService must be PRINCIPAL-BOUND when the job carries a principal (#580).
  //
  // Capabilities are only the coarse gate; row rules and field masks live in
  // `ItemService` and apply only with a `permissionCtx`. This worker used to
  // build a system ItemService for every job, so a run enqueued by a principal
  // re-resolved its capabilities at pickup (#472) and then wrote with system
  // privileges: a principal allowed to create `posts` alone resolves to
  // `items:write` and could write any collection or field through the queue.
  // The same class was closed for `ai-chat-run-worker.ts` (B72).
  //
  // Reconciler runs (agent role, no principal) and legacy capability-snapshot
  // jobs have no principal to bind, so they keep the named system posture:
  // their boundary is the agent role / intent, enforced by the harness.
  //
  // Development principals (`type: 'dev'`) also keep the system posture. They
  // resolve only in the development runtime and only with the `admin` role
  // (`EffectiveCapabilityService.resolveDev`), so their grant is a full admin
  // bundle. Their `permissionContext` has no user, role or API key, which
  // `PermissionService` resolves to *no* grants: binding it would deny every
  // write a dev admin is allowed to make. User and API-key principals never
  // take this branch.
  const bindPrincipal = !!payload.principal && payload.principal.type !== 'dev';
  // Fail closed (#580 review R2). `permissionContext` is optional on the
  // resolution type; a user or API-key job that came back without one must not
  // fall through to the system ItemService below, which is the bypass this
  // binding removes. Only jobs with no principal (reconciler, legacy) and dev
  // principals reach `itemServiceForSystem`.
  if (bindPrincipal && !capabilities.permissionContext) {
    await runService.failRun(
      payload.runId,
      'The principal resolved without a permission context; refusing to execute with system privileges.',
      { stopReason: 'capabilities_denied', code: 'PERMISSION_CONTEXT_MISSING' },
    );
    return;
  }
  const itemDeps = {
    db: deps.db,
    siteId: payload.siteId,
    userId: payload.userId ?? null,
    cache: deps.cache,
    search: deps.search,
    queue: deps.queue,
  };
  const itemService = bindPrincipal && capabilities.permissionContext
    ? itemServiceForPrincipal(itemDeps, capabilities.permissionContext)
    : itemServiceForSystem(itemDeps, 'background-worker');

  const notifications: Array<Promise<void>> = [];
  // A queued run can call an extension tool (#715) exactly as a request can.
  const externalTools = await siteExternalToolRegistry({
    db: deps.db,
    siteId: payload.siteId,
    env: deps.env as Record<string, unknown> | undefined,
    dataAccess: itemService.extensionDataAccess(),
  });
  // Generation skills in a queued run are charged to the site, and to the
  // principal when one enqueued it; reconciler runs (no principal) to the
  // site only (F3).
  const meter = meterLLM({
    llm: await resolveBudgetedConfiguredLLM(
      backgroundAiScope({
        runtime: { cache: deps.cache }, env: deps.env as Record<string, unknown> | undefined,
        siteId: payload.siteId, db: deps.db,
      }),
      generationBudgetForJob({
        db: deps.db,
        siteId: payload.siteId,
        cache: deps.cache,
        principal: payload.principal ?? null,
        env: deps.env,
      }),
    ),
    save: (usage) => runService.recordMeteredUsage(payload.runId, usage),
  });
  // Zero is a measurement too: it tells "called no model" from "not metered".
  await runService.recordMeteredUsage(payload.runId, meter.read());
  // For the tools that are open to site admins only.
  const adminTools: Parameters<typeof featureLifecycleToolsForJob>[0] = {
    db: deps.db,
    systemDb: deps.systemDb ?? deps.db,
    siteId: payload.siteId,
    runtime: deps.runtime,
    env: deps.env,
    principal: payload.principal?.type === 'dev' ? 'dev-admin' : payload.principal ? (capabilities.permissionContext ?? null) : null,
  };
  const harness = new AISecureHarness({
    db: deps.db,
    siteId: payload.siteId,
    schemaService,
    itemService,
    externalTools,
    extensionsService: new ExtensionsService({
      db: deps.db, siteId: payload.siteId, userId: payload.userId,
      permissionCtx: capabilities.permissionContext, cache: deps.cache,
      env: { ...deps.env, LUMIBASE_ENV: deps.env?.LUMIBASE_ENV ?? 'production' },
    }),
    llm: meter.llm,
    queue: deps.queue,
    // Deployment skills need the KeyProvider to decrypt target tokens; a
    // queued run must be able to do exactly what the sync path does.
    keys: deps.keys,
    cache: deps.cache,
    flowAccess: queuedFlowAccess(deps.db, capabilities.permissionContext, payload.principal?.type === 'dev'),
    // Platform write ceilings (AGENT_MAX_WRITES_PER_MINUTE …): on Workers the
    // bindings are not in `process.env`, so the worker's env is passed through.
    env: deps.env,
    featureLifecycle: featureLifecycleToolsForJob(adminTools),
    siteDoctor: siteDoctorToolsForJob(adminTools),
    // A queued run that parks (an approval, or an `askUser` question, #710)
    // must reach a person the same way a request-path run does. No Durable
    // Object namespace here, so delivery is Web Push only; the inbox poll
    // remains the fallback. Best effort: a failed send never fails the run.
    notify: (input) => {
      if (!WORKER_NOTIFICATION_KINDS.has(input.kind)) return;
      const sent = emitAgentNotification({ db: deps.db, siteId: payload.siteId, env: deps.env }, input)
        .catch((err: unknown) => {
          console.error('[agent-run-worker] notification failed', {
            siteId: payload.siteId,
            kind: input.kind,
            err: err instanceof Error ? err.message : String(err),
          });
        });
      if (deps.waitUntil) deps.waitUntil(sent);
      else notifications.push(sent);
    },
  });

  try {
    const result = await harness.execute(
      payload.skillName,
      payload.arguments,
      capabilities.capabilities,
      payload.contextMessage,
      {
        requestId: payload.requestId,
        goalId: payload.goalId,
        runId: payload.runId,
        // The governance envelope has to survive the queue hop (#455). Dropping
        // `autonomyCap` here would let a queued reconciler run execute at the
        // role's own grant level, ignoring the ceiling its intent declared —
        // the cap would look enforced in the dispatcher and not be enforced at
        // execution. Same for `intentId` (write-budget scope) and `origin`
        // (backpressure pauses reconciler work only).
        ...(payload.origin ? { origin: payload.origin } : {}),
        ...(payload.intentId ? { intentId: payload.intentId } : {}),
        ...(payload.autonomyCap !== undefined && payload.autonomyCap !== null
          ? { autonomyCap: payload.autonomyCap }
          : {}),
        ...(agentName ? { agentName } : {}),
        ...(payload.agentRole ? { agentRole: payload.agentRole } : {}),
        ...(budget ? { budget } : {}),
        // Provenance for anything this run parks (#472). A queued run has no
        // human principal, so the authority is the agent role the intent routed
        // to — re-resolved when a human approves, which is what makes disabling
        // the role stop a parked action too.
        requestedByPrincipal: payload.principal
          ? { kind: 'principal', ref: payload.principal }
          : payload.agentRole
            ? {
                kind: 'agentRole',
                role: payload.agentRole,
                intentId: payload.intentId ?? null,
                autonomyCap: payload.autonomyCap ?? null,
              }
            : null,
      },
    );
    await settleDeferralIfAny(
      runService,
      payload.runId,
      result,
      payload.origin === 'reconciler' && payload.goalId
        ? { db: deps.db, siteId: payload.siteId, goalId: payload.goalId }
        : undefined,
    );
  } catch (err) {
    // The harness records expected failures itself; this guards the worker
    // against unexpected throws so the run never sticks in `running`.
    // `runErrorMessage`, not `err.message`: a failed query's message carries its
    // bound parameters, and this string is returned by `GET /agent/runs` (#584 F4).
    await runService.failRun(payload.runId, runErrorMessage(err), { stopReason: 'worker_error' });
  } finally {
    // Again, although every model call saved its own total: a cancel writes back
    // the metrics it had read and can drop usage recorded in between.
    if (meter.read().modelCalls > 0) await runService.recordMeteredUsage(payload.runId, meter.read());
    // Each send already swallows its own failure.
    if (notifications.length > 0) await Promise.all(notifications);
  }
}

/**
 * Registers the agent-runs consumer on a long-lived runtime (Docker/Node).
 *
 * Cloudflare uses cloudflare-agent-queue.ts to call processAgentRunJob from
 * its queue() export, with the same cache/search/queue/keys providers.
 */
export function registerAgentRunWorker(deps: AgentRunWorkerDeps): void {
  deps.queue?.process<AgentRunJobPayload>(AGENT_RUNS_QUEUE, async (job) => {
    await processAgentRunJob(deps, job.data);
  });
}
