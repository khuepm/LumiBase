import { admitFlowRun } from '../services/flow-run-quota';
/**
 * Flows routes — POST-GA3.
 *
 *   GET    /api/v1/flows           list flows
 *   POST   /api/v1/flows           create flow
 *   GET    /api/v1/flows/doctor    checks and upgrade report (read-only)
 *   GET    /api/v1/flows/:id       get flow detail
 *   PATCH  /api/v1/flows/:id       update flow (graph/status)
 *   DELETE /api/v1/flows/:id       delete flow
 *   POST   /api/v1/flows/:id/upgrade                         give conditions branches
 *   GET    /api/v1/flows/:id/revisions                       list before-images
 *   POST   /api/v1/flows/:id/revisions/:revisionId/revert    go back to one
 *   POST   /api/v1/flows/:id/run   trigger a manual run
 *   GET    /api/v1/flows/:id/runs  list runs
 */

import { CONDITION_UPGRADE_ACTIONS } from '@lumibase/contracts';
import { flows, flowRuns } from '@lumibase/database';
import { and, desc, eq } from 'drizzle-orm';
import { Hono, type Context } from 'hono';
import { createMiddleware } from 'hono/factory';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { EmailService } from '../services/email/email-service';
import { runFlowDoctor } from '../services/flow-doctor';
import { FLOW_MAX_NODES, listOperations } from '../services/flow-service';
import { principalRefFromAuth } from '../services/effective-capability-service';
import { queueAccepts } from '../services/queue-routing';
import {
  createFlowRecord,
  flowPatchSchema,
  FlowSaveError,
  flowSchema,
  flowVersion,
  graphWarnings,
  listFlowRevisionRecords,
  revertFlowRecord,
  updateFlowRecord,
  upgradeFlowRecord,
  type FlowAuthor,
} from '../services/flow-management';
import {
  createPendingRun,
  executeFlowGraph,
  FLOW_RUNS_QUEUE,
  persistRunOutcome,
  runFlowSyncWithTimeout,
} from '../services/flow-run-service';

export { flowPatchSchema };

export const flowsRouter = new Hono<AppEnv>();

const requireFlowAdmin = createMiddleware<AppEnv>(async (c, next) => {
  const auth = c.get('auth');
  const roles = Array.isArray(auth?.roles) ? auth.roles : [];
  if (!roles.includes('admin')) {
    return c.json(
      { errors: [{ code: 'FORBIDDEN', message: 'Admin role required.' }] },
      403,
    );
  }

  await next();
});

/** Constant-time token comparison via SHA-256 digests (runtime-agnostic). */
async function tokensMatch(presented: string, expected: string): Promise<boolean> {
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(presented)),
    crypto.subtle.digest('SHA-256', enc.encode(expected)),
  ]);
  const va = new Uint8Array(a);
  const vb = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < va.length; i++) diff |= va[i]! ^ vb[i]!;
  return diff === 0;
}

/**
 * Webhook trigger (visual-flow-builder Req 3). Registered BEFORE the admin
 * guard: external callers authenticate with the per-flow token in
 * `triggerOptions.token` (compared constant-time), not with a CMS session.
 * `withAuth` bypasses this path for the same reason.
 */
flowsRouter.post('/:id/trigger', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const id = c.req.param('id');

  const [flow] = await db.select().from(flows).where(and(eq(flows.id, id), eq(flows.siteId, siteId)));
  if (!flow || flow.triggerType !== 'webhook' || flow.status !== 'active') {
    // One shared 404 so probing cannot distinguish missing vs inactive flows.
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Flow not found' }] }, 404);
  }

  const expected = (flow.triggerOptions as { token?: string } | null)?.token;
  if (!expected) {
    return c.json({ errors: [{ code: 'WEBHOOK_NOT_CONFIGURED', message: 'Flow has no webhook token configured.' }] }, 401);
  }
  const header = c.req.header('authorization') ?? '';
  const presented = c.req.header('x-flow-token') ?? (header.startsWith('Bearer ') ? header.slice(7) : '');
  if (!presented || !(await tokensMatch(presented, expected))) {
    return c.json({ errors: [{ code: 'UNAUTHENTICATED', message: 'Invalid webhook token.' }] }, 401);
  }

  // Same hard cap as event runs (flow-run-quota.ts): a webhook flow that
  // calls its own trigger URL stalls instead of recursing without end.
  const admission = await admitFlowRun(c.get('runtime')?.cache, siteId, id, c.env as unknown as Record<string, string | undefined>);
  if (!admission.admitted) {
    if (admission.retryAfterSeconds !== undefined) c.header('Retry-After', String(admission.retryAfterSeconds));
    return c.json(
      { errors: [{ code: admission.code, message: admission.message }] },
      admission.code === 'FLOW_RUN_QUOTA_UNAVAILABLE' ? 503 : 429,
    );
  }

  const body = await c.req.json().catch(() => ({}));
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(c.req.header())) {
    const key = k.toLowerCase();
    if (key === 'authorization' || key === 'x-flow-token' || key === 'cookie') continue;
    headers[key] = v;
  }
  const input = { body, headers, query: c.req.query() } as Record<string, unknown>;

  const [run] = await db
    .insert(flowRuns)
    .values({ siteId, flowId: id, status: 'running', input, startedAt: new Date() })
    .returning();

  // `processEnv`: on Workers the bindings are not in process.env; the run's
  // ai:decision / automation nodes read their configuration from it.
  const result = await executeFlowGraph(db, siteId, id, input, c.get('runtime').keys, run!.id, undefined, {
    processEnv: c.env as unknown as Record<string, string | undefined>,
    cache: c.get('runtime').cache,
    email: EmailService.fromEnv(c.env ?? {}),
  });

  await persistRunOutcome(db, run!.id, siteId, result);

  return c.json({ data: { runId: run!.id, status: result.status } });
});

flowsRouter.use('*', requireFlowAdmin);

// Registered before `/:id` so "operations", "doctor" and "runs" are not captured as flow ids.
flowsRouter.get('/operations', (c) => {
  return c.json({ data: { operations: listOperations() } });
});

flowsRouter.get('/doctor', async (c) => {
  const report = await runFlowDoctor({
    db: c.get('db'),
    siteId: c.get('siteId'),
    env: c.env as unknown as Record<string, unknown>,
    cache: c.get('runtime')?.cache,
  });
  return c.json({ data: report });
});

// Site-scoped run poll endpoint (high-load §10.3; design §18).
flowsRouter.get('/runs/:runId', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const runId = c.req.param('runId');
  const [run] = await db
    .select()
    .from(flowRuns)
    .where(and(eq(flowRuns.id, runId), eq(flowRuns.siteId, siteId)));
  if (!run) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Run not found' }] }, 404);
  return c.json({ data: run });
});

flowsRouter.get('/', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const rows = await db.select().from(flows).where(eq(flows.siteId, siteId));
  return c.json({ data: rows });
});

/** Validation issues and refusals of the flow write path, in the response envelope. */
function validationErrors(c: Context<AppEnv>, error: z.ZodError) {
  return c.json({ errors: error.issues.map((i) => ({ code: 'VALIDATION', message: i.message })) }, 400);
}
function saveError(c: Context<AppEnv>, error: unknown) {
  if (error instanceof FlowSaveError) return c.json({ errors: error.errors }, error.status);
  throw error;
}
const authorOf = (c: Context<AppEnv>): FlowAuthor => ({ type: 'human', userId: c.get('auth')?.userId ?? null });

flowsRouter.post('/', async (c) => {
  const parsed = flowSchema.safeParse(await c.req.json());
  if (!parsed.success) return validationErrors(c, parsed.error);
  try {
    const row = await createFlowRecord(c.get('db'), c.get('siteId'), parsed.data);
    return c.json({ data: row, meta: { warnings: graphWarnings(parsed.data.graph) } }, 201);
  } catch (error) {
    return saveError(c, error);
  }
});

flowsRouter.get('/:id', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const id = c.req.param('id');
  const [row] = await db.select().from(flows).where(and(eq(flows.id, id), eq(flows.siteId, siteId)));
  if (!row) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Flow not found' }] }, 404);
  return c.json({ data: row });
});

flowsRouter.patch('/:id', async (c) => {
  const parsed = flowPatchSchema.safeParse(await c.req.json());
  if (!parsed.success) return validationErrors(c, parsed.error);
  try {
    const { flow, warnings } = await updateFlowRecord(c.get('db'), c.get('siteId'), c.req.param('id'), {
      patch: parsed.data,
      author: authorOf(c),
    });
    return c.json({ data: flow, meta: { warnings } });
  } catch (error) {
    return saveError(c, error);
  }
});

export const flowUpgradeBody = z.object({
  baseUpdatedAt: flowVersion,
  choices: z
    .array(z.object({ nodeId: z.string().min(1), action: z.enum(CONDITION_UPGRADE_ACTIONS) }))
    .min(1)
    .max(FLOW_MAX_NODES),
});

flowsRouter.post('/:id/upgrade', async (c) => {
  const parsed = flowUpgradeBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationErrors(c, parsed.error);
  try {
    const { flow, revisionId, warnings } = await upgradeFlowRecord(c.get('db'), c.get('siteId'), c.req.param('id'), {
      ...parsed.data,
      author: authorOf(c),
    });
    return c.json({ data: { flow, revisionId }, meta: { warnings } });
  } catch (error) {
    return saveError(c, error);
  }
});

flowsRouter.get('/:id/revisions', async (c) => {
  try {
    return c.json({ data: await listFlowRevisionRecords(c.get('db'), c.get('siteId'), c.req.param('id')) });
  } catch (error) {
    return saveError(c, error);
  }
});

export const flowRevertBody = z.object({ baseUpdatedAt: flowVersion });

flowsRouter.post('/:id/revisions/:revisionId/revert', async (c) => {
  const parsed = flowRevertBody.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return validationErrors(c, parsed.error);
  try {
    const { flow, revisionId, warnings } = await revertFlowRecord(c.get('db'), c.get('siteId'), c.req.param('id'), {
      baseUpdatedAt: parsed.data.baseUpdatedAt,
      revisionId: c.req.param('revisionId'),
      author: authorOf(c),
    });
    return c.json({ data: { flow, revisionId }, meta: { warnings } });
  } catch (error) {
    return saveError(c, error);
  }
});

flowsRouter.delete('/:id', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const id = c.req.param('id');
  await db.delete(flows).where(and(eq(flows.id, id), eq(flows.siteId, siteId)));
  return c.body(null, 204);
});

flowsRouter.post('/:id/run', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const runtime = c.get('runtime');
  const id = c.req.param('id');
  const [flow] = await db.select().from(flows).where(and(eq(flows.id, id), eq(flows.siteId, siteId)));
  if (!flow) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Flow not found' }] }, 404);

  const input = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const run = await createPendingRun(db, { siteId, flowId: id, input });
  // A reference to the caller, from trusted auth middleware (never the body).
  // `ai:decision` re-resolves it when the node executes (J10, #517).
  const principal = principalRefFromAuth(c.get('auth'), siteId);

  // A runtime without the `flow-runs` binding (Workers before the operator
  // created the queue) runs inline instead of orphaning the pending row (B118).
  if (queueAccepts(runtime.queue, FLOW_RUNS_QUEUE)) {
    await runtime.queue.enqueue(FLOW_RUNS_QUEUE, 'flow:run', {
      kind: 'flow',
      siteId,
      runId: run.id,
      flowId: id,
      input,
      principal,
    });
    return c.json({ data: { runId: run.id, status: 'pending' } }, 202);
  }

  const result = await runFlowSyncWithTimeout(
    db,
    siteId,
    id,
    run.id,
    input,
    runtime.keys,
    c.env as unknown as Record<string, string | undefined>,
    { principal, cache: runtime.cache, email: EmailService.fromEnv(c.env ?? {}) },
  );
  return c.json({ data: { runId: run.id, ...result } });
});

flowsRouter.get('/:id/runs', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const id = c.req.param('id');
  const rows = await db
    .select()
    .from(flowRuns)
    .where(and(eq(flowRuns.flowId, id), eq(flowRuns.siteId, siteId)))
    .orderBy(desc(flowRuns.createdAt))
    .limit(100);
  return c.json({ data: rows });
});

// Run detail — per-node steps for the run-history panel (visual-flow-builder Req 6.2).
flowsRouter.get('/:id/runs/:runId', async (c) => {
  const siteId = c.get('siteId');
  const db = c.get('db');
  const id = c.req.param('id');
  const runId = c.req.param('runId');
  const [run] = await db
    .select()
    .from(flowRuns)
    .where(and(eq(flowRuns.id, runId), eq(flowRuns.flowId, id), eq(flowRuns.siteId, siteId)));
  if (!run) return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Run not found' }] }, 404);
  return c.json({ data: run });
});
