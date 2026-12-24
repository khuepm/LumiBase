import { flows, flowRuns, type Database } from '@lumibase/database';
import type { CacheProvider, KeyProvider, QueueProvider } from '@lumibase/runtime';
import type { AuthEvent, AuthEventType } from '@lumibase/contracts/platform';
import type { FORM_SUBMISSION_EVENT } from '@lumibase/contracts/schemas';
import { formatSafeError } from '@lumibase/contracts/utils';
import { and, eq } from 'drizzle-orm';
import { runFlow, type FlowGraph } from './flow-service';
import { queueAccepts } from './queue-routing';
import { queuedJobAllowed, type SiteWorkGate } from '../platform/tenant-state';
import { isEnvironmentSite } from './environments/isolation';
import { jobDbFor } from '../platform/database';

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
 * so a flow may start twice for one `submissionId`, but never not at all.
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
    matched.map((flow) => queue.enqueue<FlowEventJob>(FLOW_EVENTS_QUEUE, 'flow:event', { siteId: deps.siteId, flowId: flow.id, input: { event } })),
  );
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
 * schedule run because it has no principal to act as.
 */
export async function processFlowEventJob(
  db: Database,
  job: FlowEventJob,
  keys?: KeyProvider,
  extras: { cache?: CacheProvider; processEnv?: Record<string, string | undefined> } = {},
): Promise<void> {
  const [flow] = await db
    .select()
    .from(flows)
    .where(and(eq(flows.id, job.flowId), eq(flows.siteId, job.siteId)));
  if (!flow || flow.status !== 'active') return;

  const input = job.input ?? ({ event: job.event } as Record<string, unknown>);
  const [run] = await db
    .insert(flowRuns)
    .values({ siteId: job.siteId, flowId: job.flowId, status: 'running', input, startedAt: new Date() })
    .returning();

  const result = await runFlow(flow.graph as FlowGraph, input, {
    db,
    siteId: job.siteId,
    keys,
    runId: run!.id,
    ...(extras.cache ? { cache: extras.cache } : {}),
    ...(extras.processEnv ? { processEnv: extras.processEnv } : {}),
  });

  await db
    .update(flowRuns)
    .set({ status: result.status, steps: result.steps, error: result.error ?? null, finishedAt: new Date() })
    .where(eq(flowRuns.id, run!.id));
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
}

/** Registers the flow-events consumer on a long-lived runtime (Docker/Node). */
export function registerFlowEventWorker(deps: FlowEventWorkerDeps): void {
  const { queue, keys, cache, env } = deps;
  if (!queue) return;

  queue.process<FlowEventJob>(FLOW_EVENTS_QUEUE, async (job) => {
    if (!(await queuedJobAllowed(deps.tenantGate, FLOW_EVENTS_QUEUE, job.data.siteId, 'write'))) return;
    try {
      if (job.name === 'flow:event' || job.name === 'flow:scheduled') {
        await processFlowEventJob(await jobDbFor(deps.db, job.data.siteId), job.data, keys, { cache, processEnv: env });
      }
    } catch (err) {
      // A failed flow run must not crash the worker; the queue applies its
      // own retry policy.
      console.error('[flow-events] job failed', { job: job.name, err: formatSafeError(err) });
      throw err;
    }
  });
}
