import { patchSchema } from '../utils/patch-schema';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { readSiteDoctorSettings } from '../modules/site-doctor/settings';
import { IntentService, IntentServiceError, intentInputSchema } from '../services/intent-service';
import { sloReport } from '../services/intent-slo';
import type { ConfiguredLLM } from '../services/llm-provider';
import { aiScopeFor, resolveBudgetedConfiguredLLM } from '../services/ai-provider-resolution';
import {
  generationBudgetForRequest,
  generationQuotaResponse,
  GenerationQuotaError,
} from '../services/generation-quota';

/**
 * Content intent (SLO) API — /api/v1/agent/intents.
 *
 * Reads require an authenticated session (api middleware chain).
 * Mutations require the `intents:write` capability (admin role or an
 * explicit grant), mirroring how the AI chat route derives capabilities.
 */
export const intentPatchSchema = patchSchema(intentInputSchema);

export const intentsRouter = new Hono<AppEnv>();

const compileSchema = z.object({
  description: z.string().min(1).max(4000),
  collection: z.string().min(1).max(120),
});

/** `llm` is resolved only by the route that generates (`/compile`). */
function service(c: Context<AppEnv>, llm: ConfiguredLLM | null = null) {
  return new IntentService({
    db: c.get('db'),
    siteId: c.get('siteId'),
    userId: c.get('auth').userId ?? null,
    llm,
  });
}

function canWriteIntents(c: Context<AppEnv>): boolean {
  const roles = c.get('auth').roles ?? [];
  return roles.includes('admin') || roles.includes('intents:write') || roles.includes('*');
}

function forbidden(c: Context<AppEnv>) {
  return c.json(
    { errors: [{ code: 'FORBIDDEN', message: 'Capability "intents:write" is required.' }] },
    403,
  );
}

function handleError(c: Context<AppEnv>, err: unknown) {
  if (err instanceof GenerationQuotaError) return generationQuotaResponse(c, err);
  if (err instanceof IntentServiceError) {
    return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
  }
  if (err instanceof z.ZodError) {
    return c.json(
      {
        errors: err.issues.map((issue) => ({
          code: 'VALIDATION',
          message: issue.message,
          path: issue.path.map(String),
        })),
      },
      400,
    );
  }
  throw err;
}

intentsRouter.get('/', async (c) => {
  const data = await service(c).list();
  return c.json({ data });
});

/** SLO health of every intent, counted here so that no client reads the drifts. Before `/:id`. */
intentsRouter.get('/slo', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  const { sloThreshold } = await readSiteDoctorSettings(db, siteId);
  c.header('Cache-Control', 'no-store');
  return c.json({ data: await sloReport(db, siteId, sloThreshold) });
});

intentsRouter.get('/:id', async (c) => {
  try {
    const data = await service(c).get(c.req.param('id'));
    return c.json({ data });
  } catch (err) {
    return handleError(c, err);
  }
});

intentsRouter.post('/', async (c) => {
  if (!canWriteIntents(c)) return forbidden(c);
  const parsed = intentInputSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return handleError(c, parsed.error);
  try {
    const data = await service(c).create(parsed.data);
    return c.json({ data }, 201);
  } catch (err) {
    return handleError(c, err);
  }
});

intentsRouter.patch('/:id', async (c) => {
  if (!canWriteIntents(c)) return forbidden(c);
  const parsed = intentPatchSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return handleError(c, parsed.error);
  try {
    const data = await service(c).update(c.req.param('id'), parsed.data);
    return c.json({ data });
  } catch (err) {
    return handleError(c, err);
  }
});

intentsRouter.delete('/:id', async (c) => {
  if (!canWriteIntents(c)) return forbidden(c);
  try {
    const data = await service(c).remove(c.req.param('id'));
    return c.json({ data });
  } catch (err) {
    return handleError(c, err);
  }
});

intentsRouter.post('/:id/pause', async (c) => {
  if (!canWriteIntents(c)) return forbidden(c);
  try {
    const data = await service(c).pause(c.req.param('id'));
    return c.json({ data });
  } catch (err) {
    return handleError(c, err);
  }
});

intentsRouter.post('/:id/resume', async (c) => {
  if (!canWriteIntents(c)) return forbidden(c);
  try {
    const data = await service(c).resume(c.req.param('id'));
    return c.json({ data });
  } catch (err) {
    return handleError(c, err);
  }
});

/** Open/assigned/resolved drifts detected for an intent. */
intentsRouter.get('/:id/drifts', async (c) => {
  try {
    const { DriftService } = await import('../services/drift-service');
    const drift = new DriftService({ db: c.get('db'), siteId: c.get('siteId') });
    const status = c.req.query('status');
    const data = await drift.listDrifts({
      intentId: c.req.param('id'),
      ...(status ? { status } : {}),
    });
    return c.json({ data });
  } catch (err) {
    return handleError(c, err);
  }
});

/**
 * Manual reconciliation cycle: drift scan + goal generation. The same cycle
 * runs on schedule via the Flows `drift-scan` operation.
 */
intentsRouter.post('/:id/scan', async (c) => {
  if (!canWriteIntents(c)) return forbidden(c);
  try {
    const { DriftService, DriftServiceError } = await import('../services/drift-service');
    const { ReconcilerService } = await import('../services/reconciler-service');
    const { GoalDispatchService } = await import('../services/goal-dispatch-service');
    const { semanticDriftRuntimeFromEnv } = await import('../services/semantic-drift-scan');
    const deps = { db: c.get('db'), siteId: c.get('siteId') };
    const runtime = c.get('runtime');
    // Semantic rules (J12) run as the site, not as the caller: the scan is a
    // site job, and sending content is gated by aiDecisions.enabled + .drift.
    const semantic = semanticDriftRuntimeFromEnv({
      ...deps,
      cache: runtime?.cache,
      keys: runtime?.keys,
      processEnv: {
        ...(typeof process !== 'undefined' ? process.env : {}),
        ...(c.env as unknown as Record<string, string | undefined>),
      },
    });
    try {
      const scan = await new DriftService({ ...deps, semantic }).scanIntent(c.req.param('id'));
      const reconcile = await new ReconcilerService(deps).reconcileIntent(c.req.param('id'));
      // Goal creation alone used to be the end of the cycle (#455): the goal was
      // created, the drift flipped to `assigned`, and nothing ever executed it —
      // which also locked the drift out of later cycles. Dispatching here is what
      // makes this endpoint report a cycle that actually advances. `queueUnavailable`
      // in the response is how a caller on a runtime without a queue adapter
      // learns the goals were created but not dispatched.
      const runtime = c.get('runtime');
      const queue = runtime?.queue;
      const dispatch = await new GoalDispatchService({
        ...deps,
        ...(queue ? { queue } : {}),
        // Dispatched runs are admitted through `agent.runs` (#1113).
        ...(runtime ? { runtime } : {}),
      }).dispatchReconcilerGoals();
      return c.json({ data: { scan, reconcile, dispatch } });
    } catch (err) {
      if (err instanceof DriftServiceError) {
        return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
      }
      throw err;
    }
  } catch (err) {
    return handleError(c, err);
  }
});

/** Compile natural language into rules; returns a draft, never persists. */
intentsRouter.post('/compile', async (c) => {
  if (!canWriteIntents(c)) return forbidden(c);
  const parsed = compileSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) return handleError(c, parsed.error);
  try {
    const data = await service(c, await resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudgetForRequest(c))).compile(parsed.data.description, parsed.data.collection);
    return c.json({ data });
  } catch (err) {
    return handleError(c, err);
  }
});
