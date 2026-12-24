import { flows, flowRuns, type Database } from '@lumibase/database';
import type { CacheProvider, KeyProvider, QueueProvider } from '@lumibase/runtime';
import { formatSafeError } from '@lumibase/contracts/utils';
import { and, eq, sql } from 'drizzle-orm';
import type { AuthenticatedPrincipalRef } from './effective-capability-service';
import type { EmailService } from './email/email-service';
import { FLOW_MAX_NODES, flowRunActiveBudgetMs, runFlow, type FlowGraph, type FlowRunResult } from './flow-service';
import { queuedJobAllowed, type SiteWorkGate } from '../platform/tenant-state';
import { jobDbFor } from '../platform/database';
import { siteScopeWhere, type SiteScope } from '../platform/site-scope';

/**
 * Manual flow runs + AI chat async (high-load-cache-readiness §10.3).
 *
 * `POST /flows/:id/run` inserts a `pending` row and enqueues when a queue is
 * available; otherwise executes inline with `LUMIBASE_FLOW_SYNC_TIMEOUT`.
 * AI chat `Prefer: respond-async` reuses `lumibase_flow_runs` with
 * `run_type = ai_chat` (design §21.5 CHỐT).
 */

export const FLOW_RUNS_QUEUE = 'flow-runs';

export type FlowRunKind = 'flow' | 'ai_chat';

export interface FlowManualRunJob {
  kind: 'flow';
  siteId: string;
  runId: string;
  flowId: string;
  input: Record<string, unknown>;
  /**
   * Who triggered the run (J10, #517). A reference only: operations that act
   * for the caller (`ai:decision`) re-resolve capabilities when they execute.
   * Absent on jobs enqueued before this field existed.
   */
  principal?: AuthenticatedPrincipalRef | null;
}

/** Run-environment extras that operations acting for the caller need. */
export interface FlowRunExtras {
  principal?: AuthenticatedPrincipalRef | null;
  cache?: CacheProvider;
  /** Provider/quota configuration (`DECISION_*`, `ENCRYPTION_KEY`, `LUMIBASE_ENV`). */
  processEnv?: Record<string, string | undefined>;
  /**
   * Transport of the `mail` node, built where the FULL environment is known:
   * `processEnv` carries strings only, so the Workers `EMAIL` binding is not in
   * it. `null` = email is not configured.
   */
  email?: EmailService | null;
}

export interface AiChatRunJob {
  kind: 'ai_chat';
  siteId: string;
  runId: string;
  conversationId: string;
  message: string;
  /**
   * @deprecated Compatibility field for jobs enqueued before `principal` (#472).
   * A snapshot cannot notice a revoked grant while the job waits in the queue.
   */
  userCapabilities?: string[];
  /** Principal reference; capabilities are re-resolved when the job is picked up. */
  principal?: AuthenticatedPrincipalRef | null;
  userId: string | null;
}

export type FlowRunJob = FlowManualRunJob | AiChatRunJob;

export function flowSyncTimeoutMs(env?: Record<string, string | undefined>): number {
  const raw = env?.LUMIBASE_FLOW_SYNC_TIMEOUT ?? process.env.LUMIBASE_FLOW_SYNC_TIMEOUT ?? '30000';
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
}

export async function createPendingRun(
  db: Database,
  values: {
    siteId: string;
    flowId?: string | null;
    runType?: FlowRunKind;
    input: Record<string, unknown>;
  },
) {
  const [run] = await db
    .insert(flowRuns)
    .values({
      siteId: values.siteId,
      flowId: values.flowId ?? null,
      runType: values.runType ?? 'flow',
      status: 'pending',
      input: values.input,
    })
    .returning();
  return run!;
}

/**
 * `pending` → `running`, once (B166). `false` means another delivery of the job
 * already took the run, or it has ended: the caller must not execute it. Nodes
 * have side effects (http, deploy, mail) and a run has no per-step resume, so a
 * redelivered job is acked instead of run again.
 */
export async function claimPendingRun(db: Database, runId: string, siteId: string): Promise<boolean> {
  const claimed = await db
    .update(flowRuns)
    .set({ status: 'running', startedAt: new Date() })
    .where(and(eq(flowRuns.id, runId), eq(flowRuns.siteId, siteId), eq(flowRuns.status, 'pending')))
    .returning({ id: flowRuns.id });
  return claimed.length === 1;
}

/**
 * Record how a run ended. Only a `running` run is written: an outcome that
 * arrives after the run was closed (redelivery, interrupted-run sweep) is
 * dropped instead of overwriting the recorded one.
 */
export async function persistRunOutcome(
  db: Database,
  runId: string,
  siteId: string,
  result: FlowRunResult & { output?: Record<string, unknown> },
): Promise<void> {
  await db
    .update(flowRuns)
    .set({
      status: result.status,
      steps: result.steps,
      output: result.output ?? result.steps['previous'] ?? {},
      error: result.error ?? null,
      finishedAt: new Date(),
    })
    .where(and(eq(flowRuns.id, runId), eq(flowRuns.siteId, siteId), eq(flowRuns.status, 'running')));
}

export async function persistAiChatOutcome(
  db: Database,
  runId: string,
  siteId: string,
  output: Record<string, unknown>,
  status: 'success' | 'error',
  error?: string | null,
): Promise<void> {
  await db
    .update(flowRuns)
    .set({
      status,
      output,
      error: error ?? null,
      finishedAt: new Date(),
    })
    .where(and(eq(flowRuns.id, runId), eq(flowRuns.siteId, siteId), eq(flowRuns.status, 'running')));
}

/**
 * Longest a healthy run can stay `running`: its active budget, every node a
 * 60-second sleep, and ten minutes of slack.
 */
export function flowRunLeaseMs(env?: Record<string, string | undefined>): number {
  return flowRunActiveBudgetMs(env) + FLOW_MAX_NODES * 60_000 + 600_000;
}

/**
 * Close runs whose worker died: their job is not run again ({@link
 * claimPendingRun}), so nothing else would ever end them. Hourly (`serve.ts`,
 * `cloudflare-cron-parity.ts`). Overlap is safe: both this and a late worker
 * write only a `running` run. Returns how many it closed.
 */
export async function sweepInterruptedFlowRuns(deps: {
  db: Database;
  env?: Record<string, string | undefined>;
  /** Sites this pass may touch (#1110); `undefined` = every site. */
  scope?: SiteScope;
  now?: Date;
}): Promise<number> {
  const now = deps.now ?? new Date();
  const cutoff = new Date(now.getTime() - flowRunLeaseMs(deps.env));
  const closed = await deps.db
    .update(flowRuns)
    .set({
      status: 'error',
      error: 'FLOW_RUN_INTERRUPTED: the worker stopped before this run ended. It was not run again.',
      finishedAt: now,
    })
    .where(
      and(
        eq(flowRuns.status, 'running'),
        sql`coalesce(${flowRuns.startedAt}, ${flowRuns.createdAt}) < ${cutoff.toISOString()}::timestamp`,
        siteScopeWhere(flowRuns.siteId, deps.scope),
      ),
    )
    .returning({ id: flowRuns.id });
  return closed.length;
}

export async function executeFlowGraph(
  db: Database,
  siteId: string,
  flowId: string,
  input: Record<string, unknown>,
  keys: KeyProvider | undefined,
  runId: string,
  signal?: AbortSignal,
  extras: FlowRunExtras = {},
): Promise<FlowRunResult> {
  const [flow] = await db
    .select()
    .from(flows)
    .where(and(eq(flows.id, flowId), eq(flows.siteId, siteId)));
  if (!flow) {
    return { status: 'error', steps: {}, error: 'Flow not found' };
  }
  return runFlow(flow.graph as FlowGraph, input, {
    db,
    siteId,
    keys,
    flowId,
    runId,
    _signal: signal,
    principal: extras.principal ?? null,
    cache: extras.cache,
    processEnv: extras.processEnv,
    email: extras.email,
  });
}

export async function runFlowSyncWithTimeout(
  db: Database,
  siteId: string,
  flowId: string,
  runId: string,
  input: Record<string, unknown>,
  keys: KeyProvider | undefined,
  env?: Record<string, string | undefined>,
  extras: Omit<FlowRunExtras, 'processEnv'> = {},
): Promise<FlowRunResult> {
  const timeoutMs = flowSyncTimeoutMs(env);
  const signal = AbortSignal.timeout(timeoutMs);
  if (!(await claimPendingRun(db, runId, siteId))) {
    return { status: 'error', steps: {}, error: 'Flow run was already started' };
  }
  try {
    const result = await executeFlowGraph(db, siteId, flowId, input, keys, runId, signal, {
      ...extras,
      processEnv: env,
    });
    await persistRunOutcome(db, runId, siteId, result);
    return result;
  } catch (err) {
    const message =
      err instanceof Error && err.name === 'TimeoutError'
        ? `Flow exceeded sync timeout (${timeoutMs}ms). Enable a worker queue for long runs.`
        : err instanceof Error
          ? err.message
          : String(err);
    const failed: FlowRunResult = { status: 'error', steps: {}, error: message };
    await persistRunOutcome(db, runId, siteId, failed);
    return failed;
  }
}

export async function processFlowRunJob(
  db: Database,
  job: FlowRunJob,
  keys?: KeyProvider,
  env?: Record<string, string | undefined>,
  cache?: CacheProvider,
  email?: EmailService | null,
): Promise<void> {
  if (job.kind === 'ai_chat') {
    const { executeAiChatRun } = await import('./ai-chat-run-worker');
    await executeAiChatRun(db, job, keys, env, cache);
    return;
  }

  if (!(await claimPendingRun(db, job.runId, job.siteId))) return;
  const timeoutMs = flowSyncTimeoutMs(env);
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const result = await executeFlowGraph(
      db,
      job.siteId,
      job.flowId,
      job.input,
      keys,
      job.runId,
      signal,
      // The principal is a reference; ai:decision re-resolves it now.
      { principal: job.principal ?? null, cache, processEnv: env, email },
    );
    await persistRunOutcome(db, job.runId, job.siteId, result);
  } catch (err) {
    const message =
      err instanceof Error && err.name === 'TimeoutError'
        ? `Flow exceeded worker timeout (${timeoutMs}ms).`
        : err instanceof Error
          ? err.message
          : String(err);
    await persistRunOutcome(db, job.runId, job.siteId, {
      status: 'error',
      steps: {},
      error: message,
    });
  }
}

export interface FlowRunsWorkerDeps {
  db: Database;
  /** Tenant state gate (`platform/tenant-state.ts`); ungated when absent. */
  tenantGate?: SiteWorkGate;
  queue?: QueueProvider;
  cache?: CacheProvider;
  keys?: KeyProvider;
  env?: Record<string, string | undefined>;
  email?: EmailService | null;
}

export function registerFlowRunsWorker(deps: FlowRunsWorkerDeps): void {
  const { queue, keys, env, cache, email } = deps;
  if (!queue) return;

  queue.process<FlowRunJob>(FLOW_RUNS_QUEUE, async (job) => {
    if (!(await queuedJobAllowed(deps.tenantGate, FLOW_RUNS_QUEUE, job.data.siteId, 'write'))) return;
    try {
      if (job.name === 'flow:run' || job.name === 'ai:chat') {
        await processFlowRunJob(await jobDbFor(deps.db, job.data.siteId), job.data, keys, env, cache, email);
      }
    } catch (err) {
      console.error('[flow-runs] job failed', { job: job.name, err: formatSafeError(err) });
      throw err;
    }
  });
}
