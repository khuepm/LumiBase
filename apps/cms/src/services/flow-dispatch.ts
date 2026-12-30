import { flows, flowRuns, type Database } from '@lumibase/database';
import type { CacheProvider, KeyProvider, QueueProvider } from '@lumibase/runtime';
import type { AuthEvent, AuthEventType } from '@lumibase/contracts/platform';
import type { FORM_SUBMISSION_EVENT } from '@lumibase/contracts/schemas';
import { formatSafeError } from '@lumibase/contracts/utils';
import { and, eq, sql } from 'drizzle-orm';
import { nanoid } from 'nanoid';
import type { EmailService } from './email/email-service';
import { persistRunOutcome } from './flow-run-service';
import { runFlow, type FlowGraph } from './flow-service';
import { queueAccepts } from './queue-routing';
import { queuedJobAllowed, type SiteWorkGate } from '../platform/tenant-state';
import { isEnvironmentSite } from './environments/isolation';
import { jobDbFor } from '../platform/database';
import { admitFlowRun, type FlowRunAdmission, type FlowRunTrigger } from './flow-run-quota';
import { readBound } from './decision-provider';
import { flowRunRefusalsTotal } from './flow-metrics';

/**
 * Flow event trigger (visual-flow-builder Req 1).
 *
 * ItemService calls `dispatchItemEvent` after a committed create/update/delete.
 * Matching active `event` flows are enqueued one job per flow on the
 * `flow-events` queue; the consumer (`registerFlowEventWorker`, or the CF queue
 * export) loads the flow and executes it, recording a `flow_runs` row. The
 * mutate response never waits for flow execution — only for the enqueue, which
 * is non-critical and swallowed on failure.
 */

export const FLOW_EVENTS_QUEUE = 'flow-events';

export type ItemEventAction = 'create' | 'update' | 'delete';

export interface ItemEvent {
  collection: string;
  action: ItemEventAction;
  itemId: string;
  payload: Record<string, unknown>;
}

export interface FlowEventJob {
  siteId: string;
  flowId: string;
  /** Item mutation that fired the flow (event trigger). */
  event?: ItemEvent;
  /** Pre-built run input (schedule trigger); wins over `event` when set. */
  input?: Record<string, unknown>;
  /** Times the run cap re-enqueued this job with a delay (bounded, see `FLOW_RUN_MAX_DEFERRALS`). */
  deferrals?: number;
  /**
   * Identity of this dispatch, set where the job is enqueued and unchanged by
   * redelivery and deferral: the run id is derived from it, so the job runs at
   * most once (B166). In the data and not the queue's job id, because BullMQ
   * numbers jobs from 1 again when Redis is emptied. Absent on jobs enqueued
   * before v2.7.0, which run as before.
   */
  dispatchId?: string;
}

/** Trigger config for `triggerType='event'` flows, stored in `flows.trigger_options`. */
interface EventTriggerOptions {
  /** Collection name(s) to match; missing/empty = every collection. */
  collection?: string | string[];
  /** Action(s) to match; missing/empty = every action. */
  action?: string | string[];
  /**
   * Auth event type(s), e.g. `user.created`. A flow that sets this runs on
   * those auth events only, never on item mutations; a flow that does not set
   * it never runs on an auth event.
   */
  authEvent?: string | string[];
  /**
   * Form key(s) or id(s), or `*` for every form (#922). Same rule as `authEvent`: the
   * flow runs on submissions of those forms only.
   */
  formSubmission?: string | string[];
}

function asList(v: string | string[] | undefined): string[] {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function triggerMatches(options: EventTriggerOptions, collection: string, action: ItemEventAction): boolean {
  if (asList(options.authEvent).length > 0 || asList(options.formSubmission).length > 0) return false;
  const collections = asList(options.collection);
  const actions = asList(options.action);
  return (
    (collections.length === 0 || collections.includes(collection)) &&
    (actions.length === 0 || actions.includes(action))
  );
}

/** Active event-triggered flows of this site whose trigger matches the mutation. */
export async function findActiveEventFlows(
  db: Database,
  siteId: string,
  collection: string,
  action: ItemEventAction,
) {
  const rows = await db
    .select()
    .from(flows)
    .where(and(eq(flows.siteId, siteId), eq(flows.status, 'active'), eq(flows.triggerType, 'event')));
  return rows.filter((f) =>
    triggerMatches((f.triggerOptions ?? {}) as EventTriggerOptions, collection, action),
  );
}

export interface FlowDispatchDeps {
  db: Database;
  siteId: string;
  queue?: QueueProvider;
}

/**
 * Enqueue one `flow:event` job per matching flow. Never throws — flow fan-out
 * is non-critical to the mutation that triggered it.
 */
export async function dispatchItemEvent(deps: FlowDispatchDeps, event: ItemEvent): Promise<void> {
  // No `flow-events` binding (Workers before the queue exists, B118): skip the
  // lookup instead of querying flows and failing every enqueue.
  const queue = deps.queue;
  if (!queueAccepts(queue, FLOW_EVENTS_QUEUE)) return;
  try {
    // Content Environments (#853): an environment's writes never run flows.
    // Fork copies flows inactive; this is the second line (fails closed).
    if (await isEnvironmentSite(deps.db, deps.siteId)) return;
    const matched = await findActiveEventFlows(deps.db, deps.siteId, event.collection, event.action);
    if (matched.length === 0) return;
    await Promise.allSettled(
      matched.map((flow) =>
        queue.enqueue<FlowEventJob>(FLOW_EVENTS_QUEUE, 'flow:event', {
          siteId: deps.siteId,
          flowId: flow.id,
          event,
          dispatchId: nanoid(),
        }),
      ),
    );
  } catch (err) {
    console.error('[flow-dispatch] event dispatch failed', {
      collection: event.collection,
      action: event.action,
      err: formatSafeError(err),
    });
  }
}

/** Active event-triggered flows of this site that name this auth event. */
export async function findActiveAuthEventFlows(db: Database, siteId: string, type: AuthEventType) {
  const rows = await db
    .select()
    .from(flows)
    .where(and(eq(flows.siteId, siteId), eq(flows.status, 'active'), eq(flows.triggerType, 'event')));
  return rows.filter((f) => asList(((f.triggerOptions ?? {}) as EventTriggerOptions).authEvent).includes(type));
}

/**
 * Enqueue one `flow:event` job per flow triggered by an auth event. The run
 * sees it as `{ event: { type, userId, … } }`. Never throws.
 */
export async function dispatchAuthEvent(deps: FlowDispatchDeps, event: AuthEvent): Promise<void> {
  const queue = deps.queue;
  if (!queueAccepts(queue, FLOW_EVENTS_QUEUE)) return;
  try {
    if (await isEnvironmentSite(deps.db, deps.siteId)) return;
    const matched = await findActiveAuthEventFlows(deps.db, deps.siteId, event.type);
    await Promise.allSettled(
      matched.map((flow) =>
        queue.enqueue<FlowEventJob>(FLOW_EVENTS_QUEUE, 'flow:event', {
          siteId: deps.siteId,
          flowId: flow.id,
          input: { event },
          dispatchId: nanoid(),
        }),
      ),
    );
  } catch (err) {
    console.error('[flow-dispatch] auth event dispatch failed', { type: event.type, err: formatSafeError(err) });
  }
}

/** What a flow sees as `input.event` when a form is submitted. Personal data is masked. */
export interface FormSubmissionEvent {
  type: typeof FORM_SUBMISSION_EVENT;
  submissionId: string;
  submittedAt: string;
  form: { id: string; key: string; name: string };
  data: Record<string, unknown>;
}

/**
 * Enqueue one `flow:event` job per flow that listens for this form. Throws when
 * a job could not be enqueued: the caller keeps the submission and tries again,
 * and the jobs that were enqueued twice run their flow once (`dispatchId`).
 */
export async function dispatchFormEvent(deps: FlowDispatchDeps, event: FormSubmissionEvent): Promise<void> {
  const queue = deps.queue;
  if (!queueAccepts(queue, FLOW_EVENTS_QUEUE)) return;
  if (await isEnvironmentSite(deps.db, deps.siteId)) return;
  const rows = await deps.db
    .select()
    .from(flows)
    .where(and(eq(flows.siteId, deps.siteId), eq(flows.status, 'active'), eq(flows.triggerType, 'event')));
  const matched = rows.filter((f) => {
    const forms = asList(((f.triggerOptions ?? {}) as EventTriggerOptions).formSubmission);
    return forms.some((ref) => ref === '*' || ref === event.form.key || ref === event.form.id);
  });
  await Promise.all(
    matched.map((flow) => queue.enqueue<FlowEventJob>(FLOW_EVENTS_QUEUE, 'flow:event', {
        siteId: deps.siteId,
        flowId: flow.id,
        input: { event },
        dispatchId: `form:${event.submissionId}`,
      }),
    ),
  );
}

/** Run accounting was unavailable; thrown so the queue retries the job instead of acking it. */
export class FlowRunQuotaUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FlowRunQuotaUnavailableError';
  }
}

/** How far a rate-limited unattended run may be pushed back before it is recorded as skipped. */
export interface FlowDeferPolicy {
  /** Re-enqueues one job may take (`FLOW_RUN_MAX_DEFERRALS`, 0–100, default 10). */
  maxDeferrals: number;
  /** Longest delay of one re-enqueue, seconds (`FLOW_RUN_MAX_DEFER_SECONDS`, 60–43 200, default 3 600). */
  maxDelaySeconds: number;
}

export function flowDeferPolicyFromEnv(env: Readonly<Record<string, string | undefined>> | undefined): FlowDeferPolicy {
  return {
    maxDeferrals: readBound(env?.FLOW_RUN_MAX_DEFERRALS, 10, 0, 100, 'FLOW_RUN_MAX_DEFERRALS'),
    // 43 200 s is the longest delay a Cloudflare queue message can take.
    maxDelaySeconds: readBound(env?.FLOW_RUN_MAX_DEFER_SECONDS, 3_600, 60, 43_200, 'FLOW_RUN_MAX_DEFER_SECONDS'),
  };
}

type Refusal = Extract<FlowRunAdmission, { admitted: false }>;
type RateLimited = Extract<FlowRunAdmission, { code: 'FLOW_RUN_RATE_LIMITED' }>;

/**
 * Re-enqueue a rate-limited job to a later window. The n-th job refused in a
 * window gets slot n: it waits `retryAfter + floor(n / limit) × window`, so a
 * burst of 1 000 runs against a 60/min cap lands spread over the next 17
 * minutes instead of all retrying at the next minute. False when the run may
 * not be pushed back further (no queue, kill switch, deferral or delay bound).
 * An enqueue failure throws: the queue then retries the original job.
 */
async function deferRefusedRun(
  job: FlowEventJob,
  jobName: string,
  admission: RateLimited,
  queue: QueueProvider | undefined,
  cache: CacheProvider | undefined,
  policy: FlowDeferPolicy,
): Promise<boolean> {
  const attempt = job.deferrals ?? 0;
  const { window } = admission;
  if (!queue || !cache || window.limit === 0 || attempt >= policy.maxDeferrals) return false;
  const scopeKey = window.scope === 'flow' ? `flow:${encodeURIComponent(job.flowId)}` : window.scope;
  let slot = 0;
  try {
    slot = (await cache.increment(`fq:${job.siteId}:defer:${scopeKey}:${window.index}`, 1, { ttl: window.windowSeconds * 2 + 600 })) - 1;
  } catch {
    slot = 0; // no spreading without the counter; the bounds still hold
  }
  const delaySeconds = admission.retryAfterSeconds + Math.floor(Math.max(0, slot) / window.limit) * window.windowSeconds;
  if (delaySeconds > policy.maxDelaySeconds) return false;
  await queue.enqueue<FlowEventJob>(FLOW_EVENTS_QUEUE, jobName, { ...job, deferrals: attempt + 1 }, { delay: delaySeconds * 1000 });
  return true;
}

const HOUR_MS = 3_600_000;

/**
 * The id of the skipped row for one (site, flow, hour, refusal code): 21
 * base64url characters of a SHA-256, the shape of a nanoid. Deterministic, so
 * concurrent first skips of an hour meet on the primary key instead of each
 * inserting a row.
 */
async function skippedRunId(siteId: string, flowId: string, windowStart: Date, code: Refusal['code']): Promise<string> {
  return hashedRunId(['flow-run-skipped', siteId, flowId, windowStart.toISOString(), code]);
}

/** The run id of one dispatch of a flow: every delivery of the job computes the same one. */
export async function dispatchedRunId(siteId: string, flowId: string, dispatchId: string): Promise<string> {
  return hashedRunId(['flow-run', siteId, flowId, dispatchId]);
}

async function hashedRunId(parts: readonly string[]): Promise<string> {
  const material = new TextEncoder().encode(JSON.stringify(parts));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', material));
  let binary = '';
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').slice(0, 21);
}

/**
 * Record a run the cap finally refused (rate limited past the deferral bound,
 * or accounting still unavailable on the queue's last delivery) in the flow's
 * run history: ONE `skipped` row per flow per clock hour per refusal code,
 * whose `output.skipped` counts the runs, so a flood cannot itself flood
 * `flow_runs`. A single upsert on a deterministic id ({@link skippedRunId}):
 * racing consumers increment the same row.
 */
export async function recordSkippedRun(
  db: Database,
  job: FlowEventJob,
  trigger: FlowRunTrigger,
  admission: Refusal,
  now: Date = new Date(),
): Promise<void> {
  const windowStart = new Date(Math.floor(now.getTime() / HOUR_MS) * HOUR_MS);
  const message = admission.code === 'FLOW_RUN_QUOTA_UNAVAILABLE'
    ? `Skipped: ${admission.message} (still unavailable on the queue's last delivery)`
    : `Skipped by the flow run cap: ${admission.message}`;
  const id = await skippedRunId(job.siteId, job.flowId, windowStart, admission.code);
  await db
    .insert(flowRuns)
    .values({
      id,
      siteId: job.siteId,
      flowId: job.flowId,
      status: 'skipped',
      input: { trigger, window: windowStart.toISOString() },
      output: { skipped: 1, code: admission.code, ...(admission.window ? { scope: admission.window.scope } : {}) },
      error: message,
      startedAt: now,
      finishedAt: now,
    })
    .onConflictDoUpdate({
      target: flowRuns.id,
      set: {
        output: sql`jsonb_set(${flowRuns.output}, '{skipped}', to_jsonb(coalesce((${flowRuns.output}->>'skipped')::int, 0) + 1))`,
        error: message,
        finishedAt: now,
      },
      // The id already names this site and flow; never touch another row.
      where: and(eq(flowRuns.siteId, job.siteId), eq(flowRuns.status, 'skipped')),
    });
}

/**
 * Execute one enqueued flow job: re-check the flow is still active (it may
 * have been deactivated between enqueue and consume), record the run, execute,
 * persist the outcome. Shared by the Docker worker and the CF queue consumer.
 *
 * `extras` carries the same runtime providers a manual run gets (B121): the
 * cache (decision quota) and the process env (provider config). Without them
 * a scheduled `drift-scan` reports its semantic pass `unavailable`. They are
 * runtime providers, not a principal: `ai:decision` still refuses an event or
 * schedule run because it has no principal to act as. `queue` and `jobName`
 * let a rate-limited run be re-enqueued with a delay.
 */
export async function processFlowEventJob(
  db: Database,
  job: FlowEventJob,
  keys?: KeyProvider,
  extras: {
    cache?: CacheProvider;
    processEnv?: Record<string, string | undefined>;
    /** Transport of the `mail` node; see `FlowRunExtras.email`. */
    email?: EmailService | null;
    queue?: QueueProvider;
    jobName?: string;
    /**
     * This is the queue's last delivery of the job: unavailable accounting is
     * recorded as a skipped run instead of thrown into the failed set / DLQ.
     */
    finalAttempt?: boolean;
  } = {},
): Promise<void> {
  const [flow] = await db
    .select()
    .from(flows)
    .where(and(eq(flows.id, job.flowId), eq(flows.siteId, job.siteId)));
  if (!flow || flow.status !== 'active') return;

  // A redelivery of a job that already ran takes nothing from the run cap and
  // is never deferred or recorded as skipped. The insert below decides races.
  const runId = job.dispatchId ? await dispatchedRunId(job.siteId, job.flowId, job.dispatchId) : undefined;
  if (runId) {
    const [seen] = await db
      .select({ id: flowRuns.id })
      .from(flowRuns)
      .where(and(eq(flowRuns.id, runId), eq(flowRuns.siteId, job.siteId)));
    if (seen) return;
  }

  // Hard cap before anything is written (flow-run-quota.ts): a flow that
  // triggers itself stalls here. A refused run is never acked away silently:
  // unavailable accounting throws (the queue retries) and is recorded on the
  // last delivery, a rate-limited run is re-enqueued to a later window, and
  // one that still cannot run is recorded.
  const jobName = extras.jobName ?? 'flow:event';
  const trigger: FlowRunTrigger = jobName === 'flow:scheduled' ? 'schedule' : 'event';
  const admission = await admitFlowRun(extras.cache, job.siteId, job.flowId, extras.processEnv, Date.now(), trigger);
  if (!admission.admitted) {
    if (admission.code === 'FLOW_RUN_QUOTA_UNAVAILABLE') {
      flowRunRefusalsTotal.inc({ trigger, outcome: 'unavailable' });
      if (!extras.finalAttempt) throw new FlowRunQuotaUnavailableError(admission.message);
      console.warn('[flow-events] run skipped: accounting unavailable on the last delivery', { siteId: job.siteId, flowId: job.flowId });
      await recordSkippedRun(db, job, trigger, admission);
      return;
    }
    const policy = flowDeferPolicyFromEnv(extras.processEnv);
    if (await deferRefusedRun(job, jobName, admission, extras.queue, extras.cache, policy)) {
      flowRunRefusalsTotal.inc({ trigger, outcome: 'deferred' });
      return;
    }
    flowRunRefusalsTotal.inc({ trigger, outcome: 'skipped' });
    console.warn('[flow-events] run skipped by the run cap', { siteId: job.siteId, flowId: job.flowId, scope: admission.window.scope, deferrals: job.deferrals ?? 0 });
    await recordSkippedRun(db, job, trigger, admission);
    return;
  }

  const input = job.input ?? ({ event: job.event } as Record<string, unknown>);
  const insert = db
    .insert(flowRuns)
    .values({ ...(runId ? { id: runId } : {}), siteId: job.siteId, flowId: job.flowId, status: 'running', input, startedAt: new Date() });
  const [run] = await (runId ? insert.onConflictDoNothing({ target: flowRuns.id }) : insert).returning();
  if (!run) return; // another delivery of the same dispatch has the run

  const result = await runFlow(flow.graph as FlowGraph, input, {
    db,
    siteId: job.siteId,
    keys,
    flowId: job.flowId,
    runId: run.id,
    ...(extras.cache ? { cache: extras.cache } : {}),
    ...(extras.processEnv ? { processEnv: extras.processEnv } : {}),
    ...(extras.email ? { email: extras.email } : {}),
  });

  await persistRunOutcome(db, run.id, job.siteId, result);
}

export interface FlowEventWorkerDeps {
  db: Database;
  /** Tenant state gate (`platform/tenant-state.ts`); ungated when absent. */
  tenantGate?: SiteWorkGate;
  queue?: QueueProvider;
  keys?: KeyProvider;
  /** Same providers as the manual-run worker (`registerFlowRunsWorker`), B121. */
  cache?: CacheProvider;
  env?: Record<string, string | undefined>;
  email?: EmailService | null;
}

/** Registers the flow-events consumer on a long-lived runtime (Docker/Node). */
export function registerFlowEventWorker(deps: FlowEventWorkerDeps): void {
  const { queue, keys, cache, env, email } = deps;
  if (!queue) return;

  queue.process<FlowEventJob>(FLOW_EVENTS_QUEUE, async (job) => {
    if (!(await queuedJobAllowed(deps.tenantGate, FLOW_EVENTS_QUEUE, job.data.siteId, 'write'))) return;
    try {
      if (job.name === 'flow:event' || job.name === 'flow:scheduled') {
        await processFlowEventJob(await jobDbFor(deps.db, job.data.siteId), job.data, keys, {
          cache,
          processEnv: env,
          ...(email ? { email } : {}),
          queue,
          jobName: job.name,
          finalAttempt: job.attempt !== undefined && job.maxAttempts !== undefined && job.attempt >= job.maxAttempts,
        });
      }
    } catch (err) {
      // A failed flow run must not crash the worker; the queue applies its
      // own retry policy.
      console.error('[flow-events] job failed', { job: job.name, err: formatSafeError(err) });
      throw err;
    }
  });
}
