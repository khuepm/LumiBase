import { patchSchema } from '../utils/patch-schema';
import {
  activity,
  agentApprovals,
  agentGoals,
  agentRuns,
  type Database,
} from '@lumibase/database';
import {
  AGENT_RECEIPTS_ALERTS_SETTING_KEY,
  ASK_USER_LIMITS,
  dispatchKeySchema,
  goalListQuerySchema,
  RUN_CONTRACT_VERSION,
  RUN_OUTPUT_MAX_BYTES,
  RUN_PAGE,
  RUN_RESULT_MAX_ARTIFACTS,
  RUN_RESULT_MAX_TOOL_CALLS,
  RUN_RESULT_SCHEMA_VERSIONS,
  runListQuerySchema,
  type RunContract,
} from '@lumibase/contracts';
import { and, desc, eq, ne } from 'drizzle-orm';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { z } from 'zod';
import type { AppEnv } from '../env';
import { observeApprovalDecision } from '../services/agent-metrics';
import { AGENT_RUNS_QUEUE, type AgentRunJobPayload } from '../services/agent-run-worker';
import {
  AgentRunReadService,
  InvalidCursorError,
  stopReasonOf,
  type AgentGoalRow,
  type AgentRunRow,
  type RunAccess,
} from '../services/agent-run-read-service';
import {
  AGENT_SCOPE_BUDGET_KEYS,
  AGENT_SCOPE_MAX_IN_FLIGHT,
  AgentGoalDispatch,
  AgentRunLimitError,
  dispatchFingerprint,
  fingerprintMetadata,
  fingerprintOf,
  goalForCaller,
} from '../services/agent-goal-dispatch';
import {
  admitsAgentScopedRequest,
  AGENT_SCOPED_CREDENTIALS_FLAG,
  agentNameForScope,
  agentScopesEnabled,
  runAccessFor,
} from '../services/agent-scoped-credential';
import { AgentArtifactService } from '../services/agent-artifact-service';
import { AgentEvaluationService } from '../services/agent-evaluation-service';
import { AgentMemoryService } from '../services/agent-memory-service';
import { buildAgentNotifier } from '../modules/notifications/notify-context';
import { safeRequestId, maskSecrets, AgentRunService, countActiveAgentRuns, type RetryRunRefusalCode } from '../services/agent-run-service';
import { ENTITLEMENT_DIMENSIONS } from '@lumibase/contracts/platform';
import { skillCatalog } from '../services/ai-harness';
import { siteExternalToolRegistry } from '../extensions/mcp-extension-tools';
import {
  AgentQuestionService,
  QUESTION_KIND,
  QUESTION_REFUSAL_STATUS,
} from '../services/agent-question-service';
import { parseApprovalRequester } from '../services/approval-requester';
import { agentRunSchemaReady } from '../modules/agent-runs/schema-check';
import { isLocalHumanDecider } from '../services/external-action-audit';
import {
  approvalDeciderFromAuth,
  deciderNotAUser,
  principalRefFromAuth,
  resolveRequestCapabilities,
} from '../services/governed-capabilities';
import { ToolSecretError, ToolSecretService, TOOL_SECRET_MAX_LENGTH, TOOL_SECRET_MIN_LENGTH } from '../services/tool-secret-service';
import { ToolRegistryService } from '../services/tool-registry-service';
import {
  ApprovalPolicyError,
  ApprovalPolicyService,
  approvalDeadline,
  approvalNotExpired,
} from '../services/approval-policy-service';
import { describeApprovalPolicy } from '../modules/approvals/skills';
import { quotaGateFor } from '../platform/quota';
import { emitSettingSaved } from '../modules/cdc/change-feed/settings-events';

export const agentRouter = new Hono<AppEnv>();

/**
 * Second gate for agent-scoped API keys (#1116), behind the two guards in front
 * of `/api/v1/agent`. It asks only whether the key row has an agent scope, so a
 * malformed scope, an administrator grant or a switched-off flag stops here even
 * if an outer guard is ever loosened. Stays before every route.
 */
agentRouter.use('*', async (c, next) => {
  if (c.get('auth')?.apiKey?.agentScope == null || (await admitsAgentScopedRequest(c))) return next();
  return c.json(
    { errors: [{ code: 'AGENT_SCOPE_FORBIDDEN', message: 'This agent-scoped API key may not use this endpoint.' }] },
    403,
  );
});

const createGoalSchema = z.object({
  title: z.string().min(1).max(200),
  description: z.string().max(2000).optional(),
  source: z.enum(['user', 'flow', 'api', 'schedule']).default('api'),
  assigneeAgent: z.string().trim().min(1).max(100).default('lumibase-copilot'),
  priority: z.enum(['low', 'normal', 'high', 'urgent']).default('normal'),
  successCriteria: z.record(z.string(), z.unknown()).default({}),
  /** `async` enqueues a run via the QueueProvider and returns immediately (Req 3.2). */
  execution: z.enum(['sync', 'async']).default('sync'),
  /** Skill to execute when `execution: 'async'`. */
  task: z
    .object({
      skillName: z.string().min(1).max(120),
      arguments: z.record(z.string(), z.unknown()).default({}),
    })
    .optional(),
  budget: z.record(z.string(), z.unknown()).default({}),
  /** The caller's name for this submission: sending it again returns the first goal (#1116). */
  dispatchKey: dispatchKeySchema.optional(),
});

const artifactSchema = z.object({
  runId: z.string().min(1),
  type: z.enum(['schema_diff', 'page_spec', 'component_spec', 'seed_data', 'api_spec', 'prompt', 'migration']),
  title: z.string().min(1).max(200),
  target: z.string().optional(),
  content: z.record(z.string(), z.unknown()),
});

const memorySchema = z.object({
  scope: z.string().min(1).max(40),
  scopeId: z.string().optional(),
  sourceType: z.string().min(1).max(80),
  sourceId: z.string().optional(),
  content: z.string().min(1).max(8000),
  confidence: z.number().int().min(0).max(100).optional(),
});

const generateAppSchema = z.object({
  collections: z.array(z.string().min(1)).default(['products', 'orders', 'customers']),
  targetApp: z.string().min(1).default('storefront'),
  constraints: z.record(z.string(), z.unknown()).default({}),
  budget: z.record(z.string(), z.unknown()).default({ maxToolCalls: 20, timeoutMs: 30000 }),
  approvalPolicy: z.string().default('before_commit'),
});

/** Admin responses add the raw metrics and budget; an agent-scoped key never gets them. */
async function runForCaller(access: RunAccess, reads: AgentRunReadService, run: AgentRunRow) {
  const [summary] = await reads.summarize([run]);
  return access.kind === 'admin' ? { ...summary!, metrics: run.metrics, budget: run.budget } : summary!;
}

/**
 * Whose goals and runs a request to a route that predates agent-scoped keys may
 * touch. Those routes leave administrators to the guards in front of the router,
 * as before; only a key with an agent scope is decided here. Newer routes ask
 * {@link runAccessFor}, which re-resolves administrators too.
 */
async function guardedRunAccess(c: Context<AppEnv>): Promise<RunAccess | null> {
  return c.get('auth')?.apiKey?.agentScope == null ? { kind: 'admin' } : runAccessFor(c);
}

const runAccessDenied = (c: Context<AppEnv>) =>
  c.json({ errors: [{ code: 'FORBIDDEN', message: 'Agent goals and runs require an admin or an agent-scoped API key.' }] }, 403);

const notFound = (c: Context<AppEnv>, what: 'Goal' | 'Run') =>
  c.json({ errors: [{ code: 'NOT_FOUND', message: `${what} not found` }] }, 404);

const invalidCursor = (c: Context<AppEnv>, error: InvalidCursorError) =>
  c.json({ errors: [{ code: 'INVALID_CURSOR', message: error.message }] }, 400);

agentRouter.get('/goals', async (c) => {
  const access = await guardedRunAccess(c);
  if (!access) return runAccessDenied(c);
  const parsed = goalListQuerySchema.safeParse(c.req.query());
  if (!parsed.success) return validationError(c, parsed.error);
  try {
    const { rows, nextCursor } = await new AgentRunReadService(c.get('db'), c.get('siteId')).listGoals(access, parsed.data);
    return c.json({ data: rows.map((goal) => goalForCaller(access, goal)), meta: { nextCursor, limit: parsed.data.limit } });
  } catch (error) {
    if (error instanceof InvalidCursorError) return invalidCursor(c, error);
    throw error;
  }
});

agentRouter.get('/goals/:id', async (c) => {
  const access = await runAccessFor(c);
  if (!access) return runAccessDenied(c);
  const reads = new AgentRunReadService(c.get('db'), c.get('siteId'));
  const goal = await reads.getGoal(access, c.req.param('id'));
  if (!goal) return notFound(c, 'Goal');
  const run = await reads.latestRun(goal.id);
  return c.json({ data: { ...goalForCaller(access, goal), latestRun: run ? await runForCaller(access, reads, run) : null } });
});

/** The answer to a dispatch key that was used before. Reads only, so it works on a frozen site too. */
async function replayGoal(c: Context<AppEnv>, access: RunAccess, goal: AgentGoalRow, fingerprint: string | null) {
  if (fingerprintOf(goal) !== fingerprint) {
    return c.json(
      { errors: [{ code: 'DISPATCH_KEY_CONFLICT', message: 'This dispatchKey was already used for a different request.' }] },
      409,
    );
  }
  const run = await new AgentRunReadService(c.get('db'), c.get('siteId')).latestRun(goal.id);
  const body = goalForCaller(access, goal);
  return c.json({
    data: run
      ? { goal: body, runId: run.id, status: run.status, stopReason: stopReasonOf(run), replayed: true }
      : { ...body, replayed: true },
  });
}

agentRouter.post('/goals', async (c) => {
  const access = await guardedRunAccess(c);
  if (!access) return runAccessDenied(c);
  const parsed = createGoalSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const ownerAgent = access.kind === 'agent' ? access.scope : null;
  if (ownerAgent !== null) {
    if (parsed.data.execution !== 'async') {
      return c.json(
        { errors: [{ code: 'AGENT_SCOPE_ASYNC_ONLY', message: 'An agent-scoped API key submits goals with execution: "async".' }] },
        400,
      );
    }
    const refused = Object.keys(parsed.data.budget).filter((key) => !AGENT_SCOPE_BUDGET_KEYS.has(key));
    if (refused.length > 0) {
      const message = `An agent-scoped API key may only set budget: ${[...AGENT_SCOPE_BUDGET_KEYS].join(', ')}.`;
      return c.json({ errors: [{ code: 'VALIDATION', message, path: ['budget'] }] }, 400);
    }
    // Whatever the body says: the name decides autonomy and the kill switch.
    parsed.data.assigneeAgent = agentNameForScope(ownerAgent);
    parsed.data.source = 'api';
  }
  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const queue = c.get('runtime').queue;

  // Before every check that a repeated request could newly fail: the caller asks
  // what became of a submission, and its own run may be what fills the limit.
  const { dispatchKey } = parsed.data;
  const dispatch = new AgentGoalDispatch(db, siteId, ownerAgent);
  const fingerprint = dispatchKey ? await dispatchFingerprint(parsed.data) : null;
  if (dispatchKey) {
    const known = await dispatch.find(dispatchKey);
    if (known) return replayGoal(c, access, known, fingerprint);
  }

  // A frozen site rejects new goal/run creation; reads stay available (Req 14.4).
  {
    const { KillSwitchService } = await import('../services/kill-switch-service');
    if (await new KillSwitchService({ db, siteId }).isSiteFrozen()) {
      return c.json(
        { errors: [{ code: 'FROZEN', message: 'Agent runtime is frozen for this site; lift the kill switch to create goals.' }] },
        423,
      );
    }
  }

  if (parsed.data.execution === 'async') {
    if (!parsed.data.task) {
      return c.json(
        { errors: [{ code: 'VALIDATION', message: 'task.skillName is required for async execution' }] },
        400,
      );
    }
    // No queue adapter → explicit error; sync execution remains available (Req 3.3).
    if (!queue || queue.supportsQueue?.(AGENT_RUNS_QUEUE) === false) {
      return c.json(
        {
          errors: [
            {
              code: 'ASYNC_UNAVAILABLE',
              message: 'Async execution requires the agent-runs queue binding. Use execution: "sync".',
            },
          ],
        },
        400,
      );
    }
  }

  const insertGoal = async (goalDb: typeof db) => (await goalDb.insert(agentGoals).values({
    siteId,
    createdBy: auth.userId ?? null,
    title: parsed.data.title,
    description: parsed.data.description ?? null,
    source: parsed.data.source,
    assigneeAgent: parsed.data.assigneeAgent,
    priority: parsed.data.priority,
    successCriteria: parsed.data.successCriteria,
    ownerAgent,
    dispatchKey: dispatchKey ?? null,
    metadata: {
      requestId: safeRequestId(c.get('requestId')),
      ...(parsed.data.execution === 'async' ? { asyncTask: maskSecrets(parsed.data.task) } : {}),
      ...fingerprintMetadata(fingerprint),
    },
  }).returning())[0];

  /**
   * The unique index decides a race between equal dispatch keys. The loser waits
   * for the winner to commit and then fails, on the index or on a limit the
   * winner's run just filled; either way the goal it asked for now exists.
   */
  const orReplay = async (error: unknown): Promise<Response> => {
    const winner = dispatchKey ? await dispatch.find(dispatchKey) : null;
    if (winner) return replayGoal(c, access, winner, fingerprint);
    if (error instanceof AgentRunLimitError) {
      return c.json({ errors: [{ code: 'AGENT_RUN_LIMIT', message: error.message }] }, 429);
    }
    throw error;
  };

  if (parsed.data.execution === 'async') {
    const runService = new AgentRunService(db, siteId, queue, buildAgentNotifier(c));
    // Count dimension `agent.runs` (#1113): the goal and its run are written
    // together under the dimension's lock, so a refusal writes neither. With
    // no resolver registered `admit` runs them on the request's handle.
    const submitted = await quotaGateFor(c, 'rest').admit(
      { dimension: ENTITLEMENT_DIMENSIONS.agentRuns, siteId, count: countActiveAgentRuns },
      async (gateTx) => {
        const write = async (tx: typeof db) => {
          await dispatch.admit(tx);
          const created = await insertGoal(tx);
          const started = await new AgentRunService(tx, siteId, queue).ensureRun({
            requestId: c.get('requestId'),
            goalId: created!.id,
            agentName: parsed.data.assigneeAgent,
            title: parsed.data.title,
            contextMessage: parsed.data.description,
            createdBy: auth.userId ?? null,
            budget: parsed.data.budget,
            status: 'queued',
            principalAgentScope: ownerAgent,
          });
          return { goal: created, run: started };
        };
        if (gateTx) return write(gateTx);
        // A dispatch key must never name a goal whose run was not written, and the
        // scope's bound is counted under a lock: both need one transaction.
        return dispatchKey || ownerAgent !== null ? db.transaction((tx) => write(tx as unknown as typeof db)) : write(db);
      },
    ).catch(orReplay);
    if (submitted instanceof Response) return submitted;
    const { goal, run } = submitted;
    const payload: AgentRunJobPayload = {
      requestId: safeRequestId(c.get('requestId')) ?? undefined,
      siteId,
      goalId: goal!.id,
      runId: run.runId,
      skillName: parsed.data.task!.skillName,
      budget: parsed.data.budget,
      arguments: parsed.data.task!.arguments,
      // A principal reference, NOT a capability snapshot (#472). The worker
      // re-resolves the grant when it picks the job up, so a role change or a
      // revoked key between enqueue and execution takes effect.
      principal: principalRefFromAuth(auth, siteId),
      userId: auth.userId ?? null,
      contextMessage: parsed.data.description,
    };
    try {
      await queue!.enqueue(AGENT_RUNS_QUEUE, 'execute', payload);
    } catch {
      // A transport can accept a job and then lose the acknowledgement. Only
      // settle an unclaimed row; never overwrite a worker's actual outcome.
      await runService.failQueuedRun(run.runId, 'enqueue_failed');
      return c.json({ errors: [{ code: 'ENQUEUE_FAILED', message: ownerAgent !== null
        ? 'The run could not be queued and has failed. Submit the goal again with a new dispatchKey.'
        : 'The run could not be queued. Retry this run after queue recovery.', goalId: goal!.id, runId: run.runId }] }, 503);
    }
    return c.json({ data: { goal: goalForCaller(access, goal!), runId: run.runId, status: 'queued' } }, 202);
  }

  const goal = await insertGoal(db).catch(orReplay);
  if (goal instanceof Response) return goal;
  return c.json({ data: goalForCaller(access, goal!) }, 201);
});

// ── Agent roles + planner delegation (content-os task 10; Req 10.1-10.5) ───

/**
 * Shared governance gate, resolved from RBAC (#472).
 *
 * Every gate on this router used to read `auth.roles` and look for the literal
 * strings `'admin'` / `'*'` / a capability name. Only a bootstrap or dev
 * principal ever carries `'admin'`, and a normal user carries a role *id*, so in
 * practice these were bootstrap-only gates that silently rejected real site
 * admins. They now ask the same resolver the harness uses, so there is one
 * authorization model on this surface rather than two.
 *
 * `controlPlaneAdmin` is the admin bypass; a named capability is still honoured
 * for principals whose bundle grants it.
 */
async function hasGovernanceCapability(c: Context<AppEnv>, capability: string): Promise<boolean> {
  const grant = await resolveRequestCapabilities(c);
  return grant.controlPlaneAdmin || grant.capabilities.includes(capability);
}

async function canManageRoles(c: Context<AppEnv>): Promise<boolean> {
  return (await resolveRequestCapabilities(c)).controlPlaneAdmin;
}

const roleBodySchema = z.object({
  name: z.string().min(1).max(80).regex(/^[a-z][a-z0-9_-]*$/),
  description: z.string().max(500).optional(),
  systemPromptRef: z.string().max(200).optional(),
  model: z.string().max(120).optional(),
  capabilities: z.array(z.string().min(1).max(80)).max(32),
  enabled: z.boolean().optional(),
});

agentRouter.get('/roles', async (c) => {
  const { AgentRoleService } = await import('../services/agent-role-service');
  const service = new AgentRoleService({ db: c.get('db'), siteId: c.get('siteId') });
  return c.json({ data: await service.list() });
});

agentRouter.post('/roles', async (c) => {
  if (!(await canManageRoles(c))) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Managing agent roles requires an admin.' }] }, 403);
  }
  const parsed = roleBodySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const { AgentRoleService, AgentRoleError } = await import('../services/agent-role-service');
  const service = new AgentRoleService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    return c.json({ data: await service.create(parsed.data) }, 201);
  } catch (err) {
    if (err instanceof AgentRoleError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

agentRouter.patch('/roles/:name', async (c) => {
  if (!(await canManageRoles(c))) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Managing agent roles requires an admin.' }] }, 403);
  }
  const parsed = patchSchema(roleBodySchema.omit({ name: true })).safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const { AgentRoleService, AgentRoleError } = await import('../services/agent-role-service');
  const service = new AgentRoleService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    return c.json({ data: await service.update(c.req.param('name'), parsed.data) });
  } catch (err) {
    if (err instanceof AgentRoleError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

agentRouter.delete('/roles/:name', async (c) => {
  if (!(await canManageRoles(c))) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Managing agent roles requires an admin.' }] }, 403);
  }
  const { AgentRoleService, AgentRoleError } = await import('../services/agent-role-service');
  const service = new AgentRoleService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    await service.delete(c.req.param('name'));
    return c.json({ data: null });
  } catch (err) {
    if (err instanceof AgentRoleError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

const decomposeSchema = z.object({
  subGoals: z
    .array(
      z.object({
        title: z.string().min(1).max(200),
        description: z.string().max(2000).optional(),
        agentRole: z.string().min(1).max(80),
        acceptance: z.record(z.string(), z.unknown()).optional(),
      }),
    )
    .min(1)
    .max(20),
});

/** Planner: decompose a goal into role-scoped sub-goals (Req 10.1/10.3). */
agentRouter.post('/goals/:id/decompose', async (c) => {
  if (!(await hasGovernanceCapability(c, 'goals:write'))) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Capability "goals:write" is required.' }] }, 403);
  }
  const parsed = decomposeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const { PlannerService, PlannerError } = await import('../services/planner-service');
  const planner = new PlannerService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    return c.json({ data: await planner.decompose(c.req.param('id'), parsed.data.subGoals) }, 201);
  } catch (err) {
    if (err instanceof PlannerError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

/** Settles a parent goal from its children's terminal states (Req 10.5). */
agentRouter.post('/goals/:id/settle', async (c) => {
  const { PlannerService, PlannerError } = await import('../services/planner-service');
  const planner = new PlannerService({ db: c.get('db'), siteId: c.get('siteId'), notify: buildAgentNotifier(c) });
  try {
    return c.json({ data: await planner.settleParent(c.req.param('id')) });
  } catch (err) {
    if (err instanceof PlannerError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

// ── Trust ledger (content-os task 13; Req 12.5) ─────────────────────────────

/** Grants + open incidents — the trust ledger view. */
agentRouter.get('/autonomy', async (c) => {
  const { AutonomyService } = await import('../services/autonomy-service');
  const autonomy = new AutonomyService({ db: c.get('db'), siteId: c.get('siteId') });
  return c.json({
    data: {
      grants: await autonomy.listGrants(),
      openIncidents: await autonomy.listIncidents({ openOnly: true }),
    },
  });
});

agentRouter.get('/autonomy/promotions', async (c) => {
  const { TrustLedgerService } = await import('../services/trust-ledger-service');
  const ledger = new TrustLedgerService({ db: c.get('db'), siteId: c.get('siteId') });
  return c.json({ data: await ledger.listPendingProposals() });
});

const promotionCheckSchema = z.object({
  agentRole: z.string().min(1).max(120),
  capability: z.string().min(1).max(120),
});

/** Evaluates evidence and creates a proposal when eligible — never applies. */
agentRouter.post('/autonomy/promotions/check', async (c) => {
  const parsed = promotionCheckSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const { TrustLedgerService } = await import('../services/trust-ledger-service');
  const ledger = new TrustLedgerService({ db: c.get('db'), siteId: c.get('siteId') });
  const data = await ledger.proposePromotion(parsed.data.agentRole, parsed.data.capability);
  return c.json({ data }, data.proposed ? 201 : 200);
});

const promotionDecideSchema = z.object({
  decision: z.enum(['approved', 'rejected']),
  reason: z.string().max(500).optional(),
});

/** Human decision on a promotion proposal — the only path to a higher level. */
agentRouter.post('/autonomy/promotions/:id/decide', async (c) => {
  if (!(await hasGovernanceCapability(c, 'agents:freeze'))) {
    return c.json(
      { errors: [{ code: 'FORBIDDEN', message: 'Promotion decisions require an admin.' }] },
      403,
    );
  }
  if (!isLocalHumanDecider(approvalDeciderFromAuth(c.get('auth')))) {
    return c.json(
      {
        errors: [{
          code: 'HUMAN_APPROVAL_REQUIRED',
          message: 'Promotion decisions require a user signed in to LumiBase directly.',
        }],
      },
      403,
    );
  }
  const parsed = promotionDecideSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const { TrustLedgerService, TrustLedgerError } = await import('../services/trust-ledger-service');
  const ledger = new TrustLedgerService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    const data = await ledger.decidePromotion(
      c.req.param('id'),
      parsed.data.decision,
      c.get('auth').userId ?? null,
      parsed.data.reason,
    );
    return c.json({ data });
  } catch (err) {
    if (err instanceof TrustLedgerError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

// ── Constitution (content-os task 16; Req 15.1-15.6) ────────────────────────

function canEditConstitution(c: Context<AppEnv>): Promise<boolean> {
  return hasGovernanceCapability(c, 'constitution:write');
}

/** All versions plus the active one — the editor's version list. */
agentRouter.get('/constitution', async (c) => {
  const { ConstitutionService } = await import('../services/constitution-service');
  const service = new ConstitutionService({ db: c.get('db'), siteId: c.get('siteId') });
  return c.json({ data: { versions: await service.listVersions(), active: (await service.getActive()) ?? null } });
});

agentRouter.post('/constitution', async (c) => {
  if (!(await canEditConstitution(c))) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Editing the constitution requires an admin.' }] }, 403);
  }
  const body = (await c.req.json().catch(() => null)) as { evaluators?: unknown } | null;
  const { ConstitutionService, ConstitutionError } = await import('../services/constitution-service');
  const service = new ConstitutionService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    return c.json({ data: await service.createDraft(body?.evaluators, c.get('auth').userId ?? null) }, 201);
  } catch (err) {
    if (err instanceof ConstitutionError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

/**
 * NL → evaluators compile (Req 16.4). Returns a proposal only — the human
 * confirms by POSTing a draft; nothing activates from here.
 */
agentRouter.post('/constitution/compile', async (c) => {
  const parsed = z
    .object({ text: z.string().min(1).max(4000) })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const { ConstitutionService, ConstitutionError } = await import('../services/constitution-service');
  const { aiScopeFor, resolveBudgetedConfiguredLLM } = await import('../services/ai-provider-resolution');
  const { generationBudgetForRequest } = await import('../services/generation-quota');
  const service = new ConstitutionService({
    db: c.get('db'),
    siteId: c.get('siteId'),
    llm: await resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudgetForRequest(c)),
  });
  try {
    return c.json({ data: { evaluators: await service.compileFromText(parsed.data.text) } });
  } catch (err) {
    const { GenerationQuotaError, generationQuotaResponse } = await import('../services/generation-quota');
    if (err instanceof GenerationQuotaError) return generationQuotaResponse(c, err);
    if (err instanceof ConstitutionError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

const dryRunSchema = z.object({ samples: z.array(z.record(z.string(), z.unknown())).min(1).max(20) });

/** Evaluates a version against real content samples without activating (Req 15.5). */
agentRouter.post('/constitution/:id/dry-run', async (c) => {
  const parsed = dryRunSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const { ConstitutionService, ConstitutionError } = await import('../services/constitution-service');
  const { aiScopeFor, resolveBudgetedConfiguredLLM } = await import('../services/ai-provider-resolution');
  const { generationBudgetForRequest } = await import('../services/generation-quota');
  const service = new ConstitutionService({
    db: c.get('db'),
    siteId: c.get('siteId'),
    llm: await resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudgetForRequest(c)),
  });
  try {
    return c.json({ data: await service.dryRun(c.req.param('id'), parsed.data.samples) });
  } catch (err) {
    const { GenerationQuotaError, generationQuotaResponse } = await import('../services/generation-quota');
    if (err instanceof GenerationQuotaError) return generationQuotaResponse(c, err);
    if (err instanceof ConstitutionError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

agentRouter.post('/constitution/:id/activate', async (c) => {
  if (!(await canEditConstitution(c))) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: 'Activating a constitution requires an admin.' }] }, 403);
  }
  const { ConstitutionService, ConstitutionError } = await import('../services/constitution-service');
  const service = new ConstitutionService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    return c.json({ data: await service.activate(c.req.param('id'), c.get('auth').userId ?? null) });
  } catch (err) {
    if (err instanceof ConstitutionError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

// ── Kill switch (content-os task 15; Req 14.1-14.5) ─────────────────────────

const killSwitchSchema = z.object({
  scope: z.enum(['run', 'intent', 'role', 'site']),
  targetId: z.string().min(1).optional(),
  reason: z.string().max(500).optional(),
});

function canFreeze(c: Context<AppEnv>): Promise<boolean> {
  return hasGovernanceCapability(c, 'agents:freeze');
}

function canOperateAgents(c: Context<AppEnv>): Promise<boolean> {
  return hasGovernanceCapability(c, 'agents:freeze');
}

/** Active freezes + recent freeze/lift history. */
agentRouter.get('/kill-switch', async (c) => {
  const { KillSwitchService } = await import('../services/kill-switch-service');
  const service = new KillSwitchService({ db: c.get('db'), siteId: c.get('siteId') });
  return c.json({ data: { active: await service.listActive(), history: await service.listHistory(50) } });
});

agentRouter.post('/kill-switch', async (c) => {
  const parsed = killSwitchSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  // Freezing a role/site requires the dedicated capability (Req 14.3);
  // run/intent scopes accept the same operators.
  const allowed = parsed.data.scope === 'role' || parsed.data.scope === 'site'
    ? await canFreeze(c)
    : await canOperateAgents(c);
  if (!allowed) {
    return c.json(
      { errors: [{ code: 'FORBIDDEN', message: 'Capability "agents:freeze" is required.' }] },
      403,
    );
  }
  const { KillSwitchService, KillSwitchError } = await import('../services/kill-switch-service');
  const service = new KillSwitchService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    const data = await service.activate(parsed.data, c.get('auth').userId ?? null);
    return c.json({ data });
  } catch (err) {
    if (err instanceof KillSwitchError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

agentRouter.post('/kill-switch/lift', async (c) => {
  const parsed = z
    .object({ scope: z.enum(['role', 'site']), targetId: z.string().min(1).optional() })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  if (!(await canFreeze(c))) {
    return c.json(
      { errors: [{ code: 'FORBIDDEN', message: 'Capability "agents:freeze" is required.' }] },
      403,
    );
  }
  const { KillSwitchService, KillSwitchError } = await import('../services/kill-switch-service');
  const service = new KillSwitchService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    const data = await service.lift(parsed.data.scope, {
      targetRole: parsed.data.targetId,
      actor: c.get('auth').userId ?? null,
    });
    return c.json({ data });
  } catch (err) {
    if (err instanceof KillSwitchError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

// ── Veto window (content-os task 14; Req 13.2/13.4/13.6) ────────────────────

function canVeto(c: Context<AppEnv>): Promise<boolean> {
  return hasGovernanceCapability(c, 'veto');
}

/** Stagings inside their veto window, soonest deadline first. */
agentRouter.get('/staged', async (c) => {
  const { VetoService } = await import('../services/veto-service');
  const service = new VetoService({ db: c.get('db'), siteId: c.get('siteId') });
  return c.json({ data: await service.listPending() });
});

agentRouter.post('/staged/:id/veto', async (c) => {
  if (!(await canVeto(c))) {
    return c.json(
      { errors: [{ code: 'FORBIDDEN', message: 'Veto requires the admin or veto role.' }] },
      403,
    );
  }
  const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
  const { VetoService, VetoServiceError } = await import('../services/veto-service');
  const service = new VetoService({ db: c.get('db'), siteId: c.get('siteId') });
  try {
    const data = await service.veto(c.req.param('id'), c.get('auth').userId ?? null, body.reason);
    return c.json({ data });
  } catch (err) {
    if (err instanceof VetoServiceError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

agentRouter.post('/runs/:id/cancel', async (c) => {
  const access = await guardedRunAccess(c);
  if (!access) return runAccessDenied(c);
  const service = new AgentRunService(c.get('db'), c.get('siteId'), c.get('runtime').queue);
  const reason = access.kind === 'agent' ? 'cancelled_by_agent' : 'cancelled_by_user';
  const cancelled = await service.cancelRun(c.req.param('id'), reason, access);
  if (!cancelled) {
    return c.json(
      { errors: [{ code: 'NOT_CANCELLABLE', message: 'Run not found or already in a terminal state' }] },
      409,
    );
  }
  if (access.kind === 'admin') return c.json({ data: cancelled });
  return c.json({ data: await runForCaller(access, new AgentRunReadService(c.get('db'), c.get('siteId')), cancelled) });
});

/** What this site supports of the run contract, and who the caller is to it. Reads only. */
agentRouter.get('/run-contract', async (c) => {
  const access = await runAccessFor(c);
  if (!access) return runAccessDenied(c);
  const queue = c.get('runtime').queue;
  const enabled = await agentScopesEnabled(c);
  const migrated = await agentRunSchemaReady(c.get('db'));
  const queued = Boolean(queue) && queue!.supportsQueue?.(AGENT_RUNS_QUEUE) !== false;
  const contract: RunContract = {
    contractVersion: RUN_CONTRACT_VERSION,
    resultSchemaVersions: [...RUN_RESULT_SCHEMA_VERSIONS],
    limits: {
      pageDefault: RUN_PAGE.defaultLimit,
      pageMax: RUN_PAGE.maxLimit,
      outputMaxBytes: RUN_OUTPUT_MAX_BYTES,
      resultToolCalls: RUN_RESULT_MAX_TOOL_CALLS,
      resultArtifacts: RUN_RESULT_MAX_ARTIFACTS,
      scopedMaxActiveRuns: AGENT_SCOPE_MAX_IN_FLIGHT,
    },
    scopedCredentials: { flag: AGENT_SCOPED_CREDENTIALS_FLAG, enabled },
    principal:
      access.kind === 'agent'
        ? { kind: 'agent', agentScope: access.scope, agentName: agentNameForScope(access.scope) }
        : { kind: 'admin' },
    checks: [
      { id: 'migration', ok: migrated, ...(migrated ? {} : { code: 'MIGRATION_PENDING' as const }) },
      { id: 'queue', ok: queued, ...(queued ? {} : { code: 'ASYNC_UNAVAILABLE' as const }) },
      { id: 'scoped-credentials-flag', ok: enabled, ...(enabled ? {} : { code: 'FLAG_DISABLED' as const }) },
    ],
  };
  return c.json({ data: contract });
});

agentRouter.get('/runs', async (c) => {
  const access = await guardedRunAccess(c);
  if (!access) return runAccessDenied(c);
  const parsed = runListQuerySchema.safeParse({ ...c.req.query(), status: c.req.queries('status') });
  if (!parsed.success) return validationError(c, parsed.error);
  try {
    const reads = new AgentRunReadService(c.get('db'), c.get('siteId'));
    const { rows, nextCursor } = await reads.listRuns(access, parsed.data);
    return c.json({ data: access.kind === 'admin' ? rows : await reads.summarize(rows), meta: { nextCursor, limit: parsed.data.limit } });
  } catch (error) {
    if (error instanceof InvalidCursorError) return invalidCursor(c, error);
    throw error;
  }
});

agentRouter.get('/runs/:id', async (c) => {
  const access = await runAccessFor(c);
  if (!access) return runAccessDenied(c);
  const reads = new AgentRunReadService(c.get('db'), c.get('siteId'));
  const run = await reads.getRun(access, c.req.param('id'));
  return run ? c.json({ data: await runForCaller(access, reads, run) }) : notFound(c, 'Run');
});

agentRouter.get('/runs/:id/result', async (c) => {
  const access = await runAccessFor(c);
  if (!access) return runAccessDenied(c);
  const requested = c.req.query('schemaVersion');
  if (requested !== undefined && !RUN_RESULT_SCHEMA_VERSIONS.some((version) => String(version) === requested)) {
    return c.json(
      {
        errors: [{
          code: 'UNSUPPORTED_SCHEMA_VERSION',
          message: `schemaVersion must be one of ${RUN_RESULT_SCHEMA_VERSIONS.join(', ')}`,
          supported: RUN_RESULT_SCHEMA_VERSIONS,
        }],
      },
      400,
    );
  }
  const result = await new AgentRunReadService(c.get('db'), c.get('siteId')).runResult(access, c.req.param('id'));
  return result ? c.json({ data: result }) : notFound(c, 'Run');
});

/**
 * HTTP status per retry refusal. 409 is "the run or its goal is not in a state
 * that can be retried"; the others mirror what `POST /goals` answers for the same
 * condition (423 frozen, 400 no queue adapter).
 */
const RETRY_REFUSAL_STATUS: Record<RetryRunRefusalCode, 400 | 404 | 409 | 423 | 503> = {
  NOT_FOUND: 404,
  RUN_NOT_RETRYABLE: 409,
  RUN_ACTIVE: 409,
  RUN_OUTCOME_UNKNOWN: 409,
  RUN_EFFECT_RECORDED: 409,
  RETRY_SUPERSEDED: 409,
  GOAL_CLOSED: 409,
  GOAL_BUSY: 409,
  RETRY_UNRECOVERABLE: 409,
  INTENT_NOT_ACTIVE: 409,
  FROZEN: 423,
  ASYNC_UNAVAILABLE: 400,
  ENQUEUE_FAILED: 503,
};

/**
 * Retries a failed or cancelled run as a new `queued` run and enqueues it.
 *
 * It used to insert a `running` row and enqueue nothing, so a 201 here meant
 * nothing would ever execute. The retry now runs through the same queue worker,
 * claim and harness as any async run, under the requester's re-resolved rights
 * (#472); see `AgentRunService.retryRun` for the at-most-once guarantee.
 */
agentRouter.post('/runs/:id/retry', async (c) => {
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const principal = principalRefFromAuth(auth, siteId);
  if (!principal) {
    return c.json(
      {
        errors: [{
          code: 'REQUESTER_UNRESOLVED',
          message: 'A retry executes under the principal who requests it, and this request has none that can be re-resolved.',
        }],
      },
      403,
    );
  }
  const service = new AgentRunService(c.get('db'), siteId, c.get('runtime').queue);
  const result = await service.retryRun(c.req.param('id'), {
    principal,
    userId: auth.userId ?? null,
    requestId: c.get('requestId'),
  });
  if (!result.ok) {
    return c.json(
      { errors: [{ code: result.code, message: result.message }] },
      RETRY_REFUSAL_STATUS[result.code],
    );
  }
  return c.json({ data: result.retry }, 201);
});

/**
 * Agent receipts (#713): read-only aggregation of runs, tool calls, approvals,
 * vetoes, overrides, cost, drift, incidents and autonomy over a window. Under
 * the `/api/v1/agent` control-plane guard (admin only), like the trust ledger.
 */
async function receiptsWindowOrError(c: Context<AppEnv>) {
  const { agentReceiptsQuerySchema } = await import('@lumibase/contracts');
  const { resolveReceiptsWindow, AgentReceiptsError } = await import('../services/agent-receipts-service');
  const parsed = agentReceiptsQuerySchema.safeParse({ since: c.req.query('since'), until: c.req.query('until') });
  if (!parsed.success) return { error: validationError(c, parsed.error) };
  try {
    return { window: resolveReceiptsWindow(parsed.data) };
  } catch (err) {
    if (err instanceof AgentReceiptsError) {
      return { error: c.json({ errors: [{ code: err.code, message: err.message }] }, 400) };
    }
    throw err;
  }
}

agentRouter.get('/receipts', async (c) => {
  const resolved = await receiptsWindowOrError(c);
  if ('error' in resolved) return resolved.error;
  const { AgentReceiptsService } = await import('../services/agent-receipts-service');
  const report = await new AgentReceiptsService({ db: c.get('db'), siteId: c.get('siteId') }).report(resolved.window);
  return c.json({ data: report });
});

agentRouter.get('/receipts/export', async (c) => {
  const { AGENT_RECEIPTS_EXPORT_KINDS } = await import('@lumibase/contracts');
  const kind = c.req.query('kind') ?? 'runs';
  if (!(AGENT_RECEIPTS_EXPORT_KINDS as readonly string[]).includes(kind)) {
    return c.json({ errors: [{ code: 'VALIDATION', message: `kind must be one of ${AGENT_RECEIPTS_EXPORT_KINDS.join(', ')}` }] }, 400);
  }
  const resolved = await receiptsWindowOrError(c);
  if ('error' in resolved) return resolved.error;
  const { AgentReceiptsService } = await import('../services/agent-receipts-service');
  const result = await new AgentReceiptsService({ db: c.get('db'), siteId: c.get('siteId') }).exportCsv(
    kind as (typeof AGENT_RECEIPTS_EXPORT_KINDS)[number],
    resolved.window,
  );
  c.header('Content-Type', 'text/csv; charset=utf-8');
  c.header('Content-Disposition', `attachment; filename="agent-receipts-${kind}-${resolved.window.since.toISOString().slice(0, 10)}.csv"`);
  c.header('X-Export-Rows', String(result.rows));
  c.header('X-Export-Truncated', result.truncated ? 'true' : 'false');
  return c.body(result.csv, 200);
});

agentRouter.get('/receipts/alerts', async (c) => {
  const { AgentReceiptsService } = await import('../services/agent-receipts-service');
  return c.json({ data: await new AgentReceiptsService({ db: c.get('db'), siteId: c.get('siteId') }).getThresholds() });
});

agentRouter.put('/receipts/alerts', async (c) => {
  const { AgentReceiptsService, AgentReceiptsError } = await import('../services/agent-receipts-service');
  try {
    const saved = await new AgentReceiptsService({ db: c.get('db'), siteId: c.get('siteId') }).setThresholds(
      await c.req.json().catch(() => null),
    );
    await emitSettingSaved(c, AGENT_RECEIPTS_ALERTS_SETTING_KEY);
    return c.json({ data: saved });
  } catch (err) {
    if (err instanceof AgentReceiptsError) return c.json({ errors: [{ code: err.code, message: err.message }] }, 400);
    throw err;
  }
});

agentRouter.get('/tools', async (c) => {
  // Includes registered external-action tools, with their declared risk
  // metadata under `external`.
  // Extension tools (#715) are listed with the same `external` metadata.
  const externalTools = await siteExternalToolRegistry({ db: c.get('db'), siteId: c.get('siteId'), env: c.env });
  const service = new ToolRegistryService(c.get('db'), c.get('siteId'), skillCatalog(externalTools));
  const tools = await service.listTools();
  return c.json({
    data: tools.map(({ handler: _handler, ...tool }) => tool),
  });
});

/**
 * Secrets of external-action tools.
 *
 * Write-only by construction: a value can be stored, replaced and deleted, and
 * no route returns it. Managing them is reserved to a signed-in site
 * administrator. An API key is refused even with administrative rights, since
 * it is exactly the credential an agent would hold, and an agent must not be
 * able to plant or swap the secret a tool will use.
 */
async function toolSecretAdmin(c: Context<AppEnv>): Promise<boolean> {
  if (approvalDeciderFromAuth(c.get('auth')).kind !== 'human') return false;
  return (await resolveRequestCapabilities(c)).controlPlaneAdmin === true;
}

const TOOL_SECRET_FORBIDDEN = {
  errors: [{
    code: 'FORBIDDEN',
    message: 'Tool secrets are managed by a signed-in site administrator. API keys cannot manage them.',
  }],
};

const TOOL_SECRET_STATUS: Record<ToolSecretError['code'], 400 | 404 | 503> = {
  INVALID_NAME: 400,
  INVALID_VALUE: 400,
  KEYS_UNAVAILABLE: 503,
  SECRET_MISSING: 404,
  SECRET_UNREADABLE: 503,
};

function toolSecretService(c: Context<AppEnv>): ToolSecretService {
  return new ToolSecretService({ db: c.get('db'), siteId: c.get('siteId'), keys: c.get('runtime')?.keys });
}

/** Names and timestamps of the site's tool secrets. Never values. */
agentRouter.get('/tool-secrets', async (c) => {
  if (!(await toolSecretAdmin(c))) return c.json(TOOL_SECRET_FORBIDDEN, 403);
  return c.json({ data: await toolSecretService(c).list() });
});

agentRouter.put('/tool-secrets/:name', async (c) => {
  if (!(await toolSecretAdmin(c))) return c.json(TOOL_SECRET_FORBIDDEN, 403);
  const body = z
    .object({ value: z.string().min(TOOL_SECRET_MIN_LENGTH).max(TOOL_SECRET_MAX_LENGTH) })
    .strict()
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) {
    // Not `validationError(c, …)`: a zod issue can quote the received input,
    // and the input here is a secret.
    return c.json(
      {
        errors: [{
          code: 'VALIDATION',
          message: `Body must be { "value": string } with ${TOOL_SECRET_MIN_LENGTH}-${TOOL_SECRET_MAX_LENGTH} characters.`,
        }],
      },
      400,
    );
  }
  const name = c.req.param('name');
  const userId = c.get('auth').userId ?? null;
  try {
    const data = await toolSecretService(c).set(name, body.data.value, userId);
    await c.get('db').insert(activity).values({
      siteId: c.get('siteId'),
      action: 'agent.tool_secret.set',
      userId,
      payload: { name: data.name, keyId: data.keyId },
    });
    return c.json({ data });
  } catch (err) {
    if (err instanceof ToolSecretError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, TOOL_SECRET_STATUS[err.code]);
    }
    throw err;
  }
});

agentRouter.delete('/tool-secrets/:name', async (c) => {
  if (!(await toolSecretAdmin(c))) return c.json(TOOL_SECRET_FORBIDDEN, 403);
  const name = c.req.param('name');
  const removed = await toolSecretService(c).delete(name);
  if (!removed) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Secret not found' }] }, 404);
  }
  const userId = c.get('auth').userId ?? null;
  await c.get('db').insert(activity).values({
    siteId: c.get('siteId'),
    action: 'agent.tool_secret.deleted',
    userId,
    payload: { name },
  });
  return c.json({ data: { name, deleted: true } });
});

/** Values `GET /approvals?status=` accepts (B209); `all` lifts the filter. */
export const APPROVAL_LIST_STATUSES = ['pending', 'deciding', 'approved', 'rejected', 'expired', 'cancelled', 'failed', 'all'] as const;

agentRouter.get('/approvals', async (c) => {
  const db = c.get('db');
  const siteId = c.get('siteId');
  // The documented filter (B209): `status` defaults to `pending`. The route
  // used to ignore it and return the latest 100 rows of every status, so a
  // busy site could push a pending approval past the page and out of the inbox.
  const status = c.req.query('status') ?? 'pending';
  if (!(APPROVAL_LIST_STATUSES as readonly string[]).includes(status)) {
    return c.json(
      { errors: [{ code: 'VALIDATION', message: `status must be one of ${APPROVAL_LIST_STATUSES.join(', ')}` }] },
      400,
    );
  }
  const rows = await db
    .select()
    .from(agentApprovals)
    // `askUser` questions (#710) share the table but are not approvals: they
    // have no approve/reject, and listing them here invited a client to decide
    // one. They are listed at `GET /questions`.
    .where(
      and(
        eq(agentApprovals.siteId, siteId),
        ne(agentApprovals.kind, QUESTION_KIND),
        status === 'all' ? undefined : eq(agentApprovals.status, status),
      ),
    )
    .orderBy(desc(agentApprovals.createdAt))
    .limit(100);
  return c.json({ data: rows });
});

/** The policy view, with the same tool catalogue `GET /tools` lists. */
async function approvalPolicyView(c: Context<AppEnv>) {
  const db = c.get('db');
  const siteId = c.get('siteId');
  return describeApprovalPolicy(db, siteId, skillCatalog(await siteExternalToolRegistry({ db, siteId, env: c.env })));
}

/** How long approvals wait on this site, and whether expiry is working. */
agentRouter.get('/approvals/policy', async (c) => c.json({ data: await approvalPolicyView(c) }));

/**
 * Changes how long approvals parked from now on wait. A person only: with an
 * API key an agent could remove the deadline of its own proposals.
 */
agentRouter.put('/approvals/policy', async (c) => {
  const decider = approvalDeciderFromAuth(c.get('auth'));
  // The same people who may approve `setApprovalTtl`, so neither is a way around the other.
  if (!isLocalHumanDecider(decider) || !decider.userId) {
    return c.json(
      { errors: [{ code: 'HUMAN_APPROVAL_REQUIRED', message: 'The approval policy is changed by a signed-in administrator.' }] },
      403,
    );
  }
  if (!(await resolveRequestCapabilities(c)).controlPlaneAdmin) {
    return c.json({ errors: [{ code: 'CONTROL_PLANE_FORBIDDEN', message: 'Changing the approval policy requires an admin.' }] }, 403);
  }
  const body = (await c.req.json().catch(() => null)) as { ttlHours?: number | null } | null;
  try {
    await new ApprovalPolicyService({ db: c.get('db'), siteId: c.get('siteId') }).setTtl({
      ttlHours: body?.ttlHours as number | null,
      actorUserId: decider.userId,
    });
  } catch (err) {
    if (err instanceof ApprovalPolicyError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
  return c.json({ data: await approvalPolicyView(c) });
});

// ── askUser clarification questions (#710) ─────────────────────────────────

/**
 * Who may answer a question. An answer must come from a human session — never
 * from an API key, of any scope and whatever capabilities it carries: a key is
 * how an agent acts, and an agent answering its own question (an
 * organization-scoped key resolves as a control-plane admin) would close the
 * loop the tool exists to open and settle the run as `via: 'approver'` with no
 * human in the audit trail. That refusal runs first, before either branch:
 *
 * - `'approver'` — a user holding `approvals:decide` (or a control-plane admin):
 *   the operators already trusted to unblock a parked run, and the only path for
 *   reconciler runs, which have no human requester;
 * - `'requester'` — the run's requester, when that requester is a **user** who
 *   still resolves on this site and is the caller.
 *
 * The control-plane guard admits a signed-in non-administrator to the two routes
 * that use this (`isRequesterQuestionRoute`), so for them this check is the only
 * one: it has to hold on its own.
 *
 * Evaluated after existence so a 403 cannot be used to probe ids.
 */
async function questionAnswerer(
  c: Context<AppEnv>,
  requestedByPrincipal: unknown,
): Promise<'approver' | 'requester' | null> {
  const auth = c.get('auth');
  if (!auth || auth.type === 'api_key' || auth.apiKeyId || auth.apiKey) return null;
  const grant = await resolveRequestCapabilities(c);
  if (grant.controlPlaneAdmin || grant.capabilities.includes('approvals:decide')) return 'approver';
  if (!grant.allowed) return null;
  const requester = parseApprovalRequester(requestedByPrincipal);
  const caller = principalRefFromAuth(auth, c.get('siteId'));
  if (
    requester?.kind === 'principal'
    && requester.ref.type === 'user'
    && caller?.type === 'user'
    && caller.siteId === requester.ref.siteId
    && caller.userId === requester.ref.userId
  ) {
    return 'requester';
  }
  return null;
}

function questionService(c: Context<AppEnv>): AgentQuestionService {
  const environment = (c.env as { LUMIBASE_ENV?: string } | undefined)?.LUMIBASE_ENV ?? process.env.LUMIBASE_ENV;
  return new AgentQuestionService({
    db: c.get('db'),
    siteId: c.get('siteId'),
    cache: c.get('runtime')?.cache,
    ...(environment ? { environment } : {}),
  });
}

const QUESTION_STATUSES = ['pending', 'answered', 'expired', 'cancelled'] as const;

/** Questions of this site, newest first. `?status=` narrows (default `pending`; `all` for every status). */
agentRouter.get('/questions', async (c) => {
  const raw = c.req.query('status') ?? 'pending';
  if (raw !== 'all' && !(QUESTION_STATUSES as readonly string[]).includes(raw)) {
    return c.json(
      { errors: [{ code: 'VALIDATION', message: `status must be one of ${QUESTION_STATUSES.join(', ')} or all` }] },
      400,
    );
  }
  const status = raw === 'all' ? undefined : (raw as (typeof QUESTION_STATUSES)[number]);
  return c.json({ data: await questionService(c).list(status) });
});

/**
 * One question, for whoever may answer it. The guard lets a non-administrator
 * reach this route, so it checks the caller itself, and a caller who may not
 * see the question gets the answer for one that does not exist.
 */
agentRouter.get('/questions/:id', async (c) => {
  const service = questionService(c);
  const row = await service.loadRow(c.req.param('id'));
  const visible =
    row !== null &&
    // Administrator API keys read questions, though they cannot answer one.
    ((await resolveRequestCapabilities(c)).controlPlaneAdmin || (await questionAnswerer(c, row.requestedByPrincipal)) !== null);
  const question = visible ? await service.get(row.id) : null;
  if (!question) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Question not found' }] }, 404);
  }
  return c.json({ data: question });
});

/**
 * Answers a question and resumes its run (#710). Idempotent by refusal: the
 * answer claims the `pending` row in the same transaction that resumes the run,
 * so a second answer gets 409 and never a second resume.
 */
agentRouter.post('/questions/:id/answer', async (c) => {
  const body = z
    .object({ answer: z.string().trim().min(1).max(ASK_USER_LIMITS.answer) })
    .strict()
    .safeParse(await c.req.json().catch(() => null));
  if (!body.success) {
    return validationError(c, body.error);
  }

  const service = questionService(c);
  const existing = await service.loadRow(c.req.param('id'));
  if (!existing) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Question not found' }] }, 404);
  }
  const via = await questionAnswerer(c, existing.requestedByPrincipal);
  if (!via) {
    return c.json(
      {
        errors: [{
          code: 'FORBIDDEN',
          message:
            'Only a signed-in user may answer: the run\'s requesting user or a holder of "approvals:decide". API keys cannot answer.',
        }],
      },
      403,
    );
  }

  const result = await service.answer({
    questionId: existing.id,
    answer: body.data.answer,
    answeredBy: c.get('auth')?.userId ?? null,
    via,
  });
  if (!result.ok) {
    return c.json({ errors: [{ code: result.code, message: result.message }] }, QUESTION_REFUSAL_STATUS[result.code]);
  }
  return c.json({ data: result.question });
});

const agentDecideSchema = z.object({
  reviewerRunId: z.string().min(1),
  decision: z.enum(['approved', 'rejected']),
  confidence: z.number().min(0).max(1),
  reason: z.string().max(1000).optional(),
});

/**
 * Agent-as-reviewer decision (content-os task 11; Req 11.2-11.4). Approvals
 * finalize only on confident approve; rejections/low confidence escalate to
 * a human with a deep-link and the approval stays pending.
 */
agentRouter.post('/approvals/:id/agent-decide', async (c) => {
  const parsed = agentDecideSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const { ReviewerService, ReviewerError } = await import('../services/reviewer-service');
  const { buildAuthorizedHarness } = await import('./ai');
  const auth = c.get('auth');
  // Resolved once, from RBAC (#472), and used for BOTH the reviewer's own gate
  // and the capability check inside `executeApproved`. Two different sources here
  // would mean a reviewer could pass one check and fail the other.
  const deciderCapabilities = (await resolveRequestCapabilities(c)).capabilities;
  const service = new ReviewerService({
    db: c.get('db'),
    siteId: c.get('siteId'),
    // A confident agent approval executes the stored action, exactly as a
    // human approval does (#453). Same fully-wired harness, so a missing
    // dependency fails loudly instead of resolving as a phantom side effect.
    execute: async ({ legacyApprovalId }) => {
      if (!legacyApprovalId) {
        return { executed: false, message: 'Approval has no stored action to execute.' };
      }
      const result = await (await buildAuthorizedHarness(c)).executeApproved(
        legacyApprovalId,
        auth.userId ?? null,
        deciderCapabilities,
        // The caller of this route is a reviewing agent, whatever credential
        // it presents.
        { kind: 'agent' },
      );
      return { executed: result.status === 'executed', message: result.message };
    },
  });
  try {
    const data = await service.decide({
      approvalId: c.req.param('id'),
      reviewerRunId: parsed.data.reviewerRunId,
      decision: parsed.data.decision,
      confidence: parsed.data.confidence,
      reason: parsed.data.reason,
      capabilities: deciderCapabilities,
    });
    return c.json({ data });
  } catch (err) {
    if (err instanceof ReviewerError) {
      return c.json({ errors: [{ code: err.code, message: err.message }] }, err.status as 400);
    }
    throw err;
  }
});

/**
 * Deciding an approval is a governed write: it releases a parked, already
 * risk-classified action. It requires the same capability as freezing/operating
 * agents rather than mere tenant membership.
 */
async function canDecideApprovals(c: Context<AppEnv>): Promise<boolean> {
  const grant = await resolveRequestCapabilities(c);
  return grant.controlPlaneAdmin || grant.capabilities.includes('approvals:decide');
}

/** Harness refusals this route reports under their own code; the rest stay `EXECUTION_FAILED`. */
const DECIDE_REFUSAL_STATUS: Readonly<Record<string, 403 | 409>> = {
  HUMAN_APPROVAL_REQUIRED: 403,
  EXPIRED: 409,
};

/**
 * Human approval decision (#453 / G1).
 *
 * An "approved" decision must EXECUTE or RESUME the stored action, not just
 * flip a status column. Previously this handler updated `agent_approvals` and
 * returned the row, leaving the run parked in `awaiting_approval` and the tool
 * call in `pending_approval` — a success-shaped response with no side effect.
 *
 * The claim → execute → finalize sequence lives in the harness, not here, so
 * that this route, the agent-reviewer route and the legacy
 * `/ai/approvals/:id/decide` all serialize against the SAME conditional
 * update. An earlier version of this fix claimed the row in the route too;
 * the harness then found the approval no longer `pending` and denied every
 * single approve. One owner of that transition, not two.
 *
 * A rejection has no side effect to order, so it is written directly here,
 * guarded on `pending` so it cannot overwrite a concurrent approve.
 */
agentRouter.post('/approvals/:id/decide', async (c) => {
  const body = z.object({
    decision: z.enum(['approved', 'rejected']),
    reason: z.string().max(1000).optional(),
  }).safeParse(await c.req.json().catch(() => null));
  if (!body.success) {
    return validationError(c, body.error);
  }

  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const approvalId = c.req.param('id');
  const [existing] = await db
    .select()
    .from(agentApprovals)
    .where(and(eq(agentApprovals.id, approvalId), eq(agentApprovals.siteId, siteId)))
    .limit(1);

  if (!existing) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Approval not found' }] }, 404);
  }
  // Capability is checked after existence so a caller without it cannot use
  // the response code to probe which approval ids exist in another tenant —
  // a cross-tenant id already returned 404 above.
  if (!(await canDecideApprovals(c))) {
    return c.json(
      { errors: [{ code: 'FORBIDDEN', message: 'Capability "approvals:decide" is required.' }] },
      403,
    );
  }
  if (!auth.userId) return deciderNotAUser(c);
  if (existing.kind === QUESTION_KIND) {
    // A rejection here would mark the row decided and leave its run parked in
    // `waiting_user` until the timeout; an approval has nothing to execute.
    return questionNotDecidable(c, approvalId);
  }
  if (existing.status !== 'pending') {
    return c.json({ errors: [{ code: 'CONFLICT', message: 'Approval already processed' }] }, 409);
  }
  if (existing.expiresAt && existing.expiresAt <= new Date()) {
    return c.json({ errors: [{ code: 'EXPIRED', message: 'Approval expired' }] }, 409);
  }

  if (body.data.decision === 'approved') {
    if (!existing.legacyApprovalId) {
      // Without the stored action there is nothing to execute, and reporting
      // success here is exactly the success-shaped stub this issue forbids.
      return c.json(
        {
          errors: [{
            code: 'NO_STORED_ACTION',
            message: 'Approval has no stored action to execute.',
          }],
        },
        422,
      );
    }

    // The harness owns the whole claim → execute → finalize sequence, and is
    // the single serialization point shared by this route, the agent-reviewer
    // route and the legacy `/ai/approvals/:id/decide`. Claiming the row here
    // as well would take it out of `pending` before the harness looks, which
    // is exactly what made the first version of this fix respond 409 to every
    // approve.
    const { buildAuthorizedHarness } = await import('./ai');
    // The decider's own live capabilities (#472). They are one half of the check:
    // the harness re-resolves the REQUESTER's grant too and executes with the
    // intersection, under the requester's row/field rules. An earlier version of
    // this comment claimed execution used the decider's grant alone — it did, and
    // that was the defect: an action parked by a user who was since demoted still
    // ran, with the approver's reach.
    const result = await (await buildAuthorizedHarness(c)).executeApproved(
      existing.legacyApprovalId,
      auth.userId,
      (await resolveRequestCapabilities(c)).capabilities,
      approvalDeciderFromAuth(auth),
    );

    if (result.status !== 'executed') {
      const refusal = result.code ? DECIDE_REFUSAL_STATUS[result.code] : undefined;
      if (refusal) {
        return c.json({ errors: [{ code: result.code, message: result.message ?? 'Refused' }] }, refusal);
      }
      // Kill switch, cancellation, expiry, a lost race, or a genuine failure.
      // The harness has already released its claim, so the approval is pending
      // again and an operator can retry or reject it.
      return c.json(
        { errors: [{ code: 'EXECUTION_FAILED', message: result.message ?? 'Execution failed' }] },
        409,
      );
    }

    // The harness committed the transition; re-read for the caller.
    const [decided] = await db
      .select()
      .from(agentApprovals)
      .where(and(eq(agentApprovals.id, approvalId), eq(agentApprovals.siteId, siteId)))
      .limit(1);
    const row = decided ?? existing;

    // The decision reason is the route's to record; the harness does not carry it.
    if (body.data.reason) {
      await db
        .update(agentApprovals)
        .set({ decisionReason: body.data.reason })
        .where(and(eq(agentApprovals.id, approvalId), eq(agentApprovals.siteId, siteId)));
    }

    return c.json({
      data: row,
      meta: { execution: { status: result.status, runId: result.runId, toolCallId: result.toolCallId } },
    });
  }

  // Rejection also goes through the harness, for the same reason an approve
  // does: `rejectApproval` claims `agent_approvals` first and only then takes
  // the legacy record, so a reject and a concurrent approve contend for one
  // row. Rejecting here first would take that row out of `pending`, the
  // harness would then find nothing to claim, and the legacy record would be
  // left behind — the parked action still executable through
  // `/ai/approvals/:id/decide`.
  if (existing.legacyApprovalId) {
    const { buildAuthorizedHarness } = await import('./ai');
    const harness = await buildAuthorizedHarness(c);
    const rejected = await harness.rejectApproval(
      existing.legacyApprovalId,
      auth.userId,
      approvalDeciderFromAuth(auth),
    );
    if (!rejected) {
      if (await harness.approvalExpired(existing.legacyApprovalId)) {
        return c.json({ errors: [{ code: 'EXPIRED', message: 'Approval expired' }] }, 409);
      }
      return c.json({ errors: [{ code: 'CONFLICT', message: 'Approval already processed' }] }, 409);
    }

    const [decided] = await db
      .select()
      .from(agentApprovals)
      .where(and(eq(agentApprovals.id, approvalId), eq(agentApprovals.siteId, siteId)))
      .limit(1);
    const row = decided ?? existing;

    if (body.data.reason) {
      await db
        .update(agentApprovals)
        .set({ decisionReason: body.data.reason })
        .where(and(eq(agentApprovals.id, approvalId), eq(agentApprovals.siteId, siteId)));
    }

    return c.json({ data: row });
  }

  // No linked legacy record: nothing to execute later, so the reject is a
  // plain guarded write here.
  const [record] = await db
    .update(agentApprovals)
    .set({
      status: 'rejected',
      decidedAt: new Date(),
      decidedBy: auth.userId ?? null,
      decisionReason: body.data.reason ?? null,
    })
    .where(and(
      eq(agentApprovals.id, approvalId),
      eq(agentApprovals.siteId, siteId),
      eq(agentApprovals.status, 'pending'),
      approvalNotExpired(new Date()),
    ))
    .returning();

  if (!record) {
    return c.json({ errors: [{ code: 'CONFLICT', message: 'Approval already processed' }] }, 409);
  }

  observeApprovalDecision(record);
  return c.json({ data: record });
});

/**
 * Reopens an approval that stopped at `failed` (#453).
 *
 * A skill that reached a service and then failed leaves an unknown amount of
 * work done, so the approval is parked at `failed` rather than silently
 * re-offered — retrying it could repeat a non-idempotent mutation. This is the
 * deliberate way back: a human checks what actually happened and reopens it.
 *
 * Requires the same capability as deciding, because reopening is what makes a
 * second execution possible. The reason is mandatory and audited: the whole
 * point is a record of who judged the retry safe, and why.
 */
agentRouter.post('/approvals/:id/reopen', async (c) => {
  const parsed = z
    .object({ reason: z.string().min(1).max(1000) })
    .safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }

  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const approvalId = c.req.param('id');

  const [existing] = await db
    .select()
    .from(agentApprovals)
    .where(and(eq(agentApprovals.id, approvalId), eq(agentApprovals.siteId, siteId)))
    .limit(1);

  if (!existing) {
    return c.json({ errors: [{ code: 'NOT_FOUND', message: 'Approval not found' }] }, 404);
  }
  if (!(await canDecideApprovals(c))) {
    return c.json(
      { errors: [{ code: 'FORBIDDEN', message: 'Capability "approvals:decide" is required.' }] },
      403,
    );
  }
  if (existing.kind === QUESTION_KIND) {
    return questionNotDecidable(c, approvalId);
  }
  // A veto commit that died after applying its patch is quarantined `failed`
  // by the claim sweep. Reopening it would hand it back to the veto sweep,
  // which would apply the same staging again (B131), so refuse it here and
  // leave the decision on the live content to a human edit.
  if (existing.kind === 'veto' && existing.status === 'failed') {
    const { VetoService } = await import('../services/veto-service');
    if (await new VetoService({ db, siteId }).isStagingApplied(approvalId)) {
      return c.json(
        {
          errors: [
            {
              code: 'VETO_ALREADY_APPLIED',
              message: 'The staged change is already live; reopening would apply it twice.',
            },
          ],
        },
        409,
      );
    }
  }

  // The transition and its audit commit together. Reopening authorizes a second
  // run of an action that may already have taken effect, so the record of who
  // authorized it and why is part of the authorization — not a log line that
  // may or may not follow it. Split, a failing insert would leave the approval
  // executable again with no audit trail at all.
  //
  // Duck-typed like `config-import-service.ts`: the fake-DB route suites have
  // no `transaction`, and the ordering is still correct without one.
  const withTx = db as typeof db & {
    transaction?: <T>(cb: (tx: typeof db) => Promise<T>) => Promise<T>;
  };

  // A reopened approval gets a fresh deadline. Other kinds keep their own.
  const expiresAt =
    existing.kind === 'approval'
      ? approvalDeadline(await new ApprovalPolicyService({ db, siteId }).getTtl(), new Date())
      : null;

  const reopenWithin = async (tx: typeof db) => {
    // Only `failed` reopens. A decided approval must not be revived, and a
    // `deciding` row belongs to a live execution or the claim sweeper.
    const [row] = await tx
      .update(agentApprovals)
      .set({
        status: 'pending',
        decidedAt: null,
        decidedBy: null,
        ...(existing.kind === 'approval' ? { expiresAt } : {}),
        decisionReason: `reopened by ${auth.userId ?? 'unknown'}: ${parsed.data.reason}`.slice(0, 1000),
      })
      .where(and(
        eq(agentApprovals.id, approvalId),
        eq(agentApprovals.siteId, siteId),
        eq(agentApprovals.status, 'failed'),
      ))
      .returning();

    if (!row) return undefined;

    await tx.insert(activity).values({
      siteId,
      action: 'approval.reopened',
      payload: {
        approvalId,
        reopenedBy: auth.userId ?? null,
        reason: parsed.data.reason,
        previousReason: existing.decisionReason,
      },
    });

    return row;
  };

  const reopened =
    typeof withTx.transaction === 'function'
      ? await withTx.transaction(reopenWithin)
      : await reopenWithin(db);

  if (!reopened) {
    return c.json(
      {
        errors: [{
          code: 'CONFLICT',
          message: `Only a failed approval can be reopened (this one is ${existing.status}).`,
        }],
      },
      409,
    );
  }

  return c.json({ data: reopened });
});

agentRouter.get('/artifacts', async (c) => {
  const service = new AgentArtifactService(c.get('db'), c.get('siteId'));
  return c.json({ data: await service.listArtifacts(c.req.query('runId')) });
});

agentRouter.post('/artifacts', async (c) => {
  const parsed = artifactSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const service = new AgentArtifactService(c.get('db'), c.get('siteId'));
  return c.json({ data: await service.createArtifact(parsed.data) }, 201);
});

agentRouter.post('/artifacts/:id/evaluate', async (c) => {
  const runId = c.req.query('runId');
  if (!runId) {
    return c.json({ errors: [{ code: 'VALIDATION', message: 'runId query is required' }] }, 400);
  }
  const service = new AgentEvaluationService(c.get('db'), c.get('siteId'));
  return c.json({ data: await service.evaluateArtifact({ runId, artifactId: c.req.param('id') }) });
});

agentRouter.post('/artifacts/:id/publish', async (c) => {
  const body = z.object({ overrideReason: z.string().optional() }).safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) {
    return validationError(c, body.error);
  }
  const { aiScopeFor, resolveBudgetedConfiguredLLM } = await import('../services/ai-provider-resolution');
  const { generationBudgetForRequest, GenerationQuotaError, generationQuotaResponse } = await import('../services/generation-quota');
  const service = new AgentArtifactService(c.get('db'), c.get('siteId'), {
    llm: await resolveBudgetedConfiguredLLM(aiScopeFor(c), generationBudgetForRequest(c)),
  });
  let result: Awaited<ReturnType<typeof service.publishArtifact>>;
  try {
    result = await service.publishArtifact(c.req.param('id'), body.data.overrideReason);
  } catch (err) {
    if (err instanceof GenerationQuotaError) return generationQuotaResponse(c, err);
    throw err;
  }
  if (!result.allowed) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: result.message }] }, 403);
  }
  return c.json({ data: result.artifact });
});

agentRouter.post('/artifacts/:id/rollback', async (c) => {
  const body = z.object({ reason: z.string().optional() }).safeParse(await c.req.json().catch(() => ({})));
  if (!body.success) {
    return validationError(c, body.error);
  }
  const service = new AgentArtifactService(c.get('db'), c.get('siteId'));
  const result = await service.rollbackArtifact(c.req.param('id'), body.data.reason);
  if (!result.allowed) {
    return c.json({ errors: [{ code: 'FORBIDDEN', message: result.message }] }, 403);
  }
  return c.json({ data: result.artifact });
});

agentRouter.get('/memory', async (c) => {
  const service = new AgentMemoryService(c.get('db'), c.get('siteId'));
  return c.json({ data: await service.buildContext({ scope: c.req.query('scope'), scopeId: c.req.query('scopeId') }) });
});

agentRouter.post('/memory', async (c) => {
  const parsed = memorySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }
  const service = new AgentMemoryService(c.get('db'), c.get('siteId'));
  return c.json({ data: await service.writeMemory(parsed.data) }, 201);
});

agentRouter.post('/generate-app', async (c) => {
  const parsed = generateAppSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return validationError(c, parsed.error);
  }

  const db = c.get('db');
  const siteId = c.get('siteId');
  const auth = c.get('auth');
  const runService = new AgentRunService(db, siteId, c.get('runtime').queue, undefined, quotaGateFor(c, 'rest'));
  const artifactService = new AgentArtifactService(db, siteId);
  const evaluationService = new AgentEvaluationService(db, siteId);

  const run = await runService.ensureRun({
    requestId: c.get('requestId'),
    agentName: 'lumibase-app-generator',
    title: `Generate ${parsed.data.targetApp}`,
    contextMessage: `Generate app from ${parsed.data.collections.join(', ')}`,
    createdBy: auth.userId ?? null,
    budget: parsed.data.budget,
  });

  const pageArtifact = await artifactService.createArtifact({
    runId: run.runId,
    type: 'page_spec',
    title: `${parsed.data.targetApp} pages`,
    content: {
      targetApp: parsed.data.targetApp,
      collections: parsed.data.collections,
      constraints: parsed.data.constraints,
      pages: parsed.data.collections.map((collection) => ({ collection, route: `/${collection}` })),
    },
    metadata: { approvalPolicy: parsed.data.approvalPolicy },
  });
  const componentArtifact = await artifactService.createArtifact({
    runId: run.runId,
    type: 'component_spec',
    title: `${parsed.data.targetApp} components`,
    content: {
      targetApp: parsed.data.targetApp,
      components: parsed.data.collections.map((collection) => ({ name: `${collection}List`, collection })),
    },
    metadata: { approvalPolicy: parsed.data.approvalPolicy },
  });
  const seedArtifact = await artifactService.createArtifact({
    runId: run.runId,
    type: 'seed_data',
    title: `${parsed.data.targetApp} seed data`,
    content: {
      collections: Object.fromEntries(
        parsed.data.collections.map((collection) => [
          collection,
          [{ id: `${collection}_sample`, status: 'draft' }],
        ]),
      ),
    },
    metadata: { approvalPolicy: parsed.data.approvalPolicy },
  });
  const apiArtifact = await artifactService.createArtifact({
    runId: run.runId,
    type: 'api_spec',
    title: `${parsed.data.targetApp} API spec`,
    content: {
      openapi: '3.1.0',
      info: { title: `${parsed.data.targetApp} generated API`, version: '0.1.0' },
      paths: Object.fromEntries(
        parsed.data.collections.map((collection) => [`/${collection}`, { get: { summary: `List ${collection}` } }]),
      ),
    },
    metadata: { approvalPolicy: parsed.data.approvalPolicy },
  });

  const evaluations = await Promise.all([
    evaluationService.evaluateArtifact({ runId: run.runId, artifactId: pageArtifact.id }),
    evaluationService.evaluateArtifact({ runId: run.runId, artifactId: componentArtifact.id }),
    evaluationService.evaluateArtifact({ runId: run.runId, artifactId: seedArtifact.id }),
    evaluationService.evaluateArtifact({ runId: run.runId, artifactId: apiArtifact.id }),
  ]);
  await runService.closeRun(run.runId, { artifacts: 4, evaluations: evaluations.length });

  return c.json({ data: { run, artifacts: [pageArtifact, componentArtifact, seedArtifact, apiArtifact], evaluations } }, 201);
});

/** Refusal for approval routes that are handed an `askUser` question id (#710). */
function questionNotDecidable(c: Context<AppEnv>, id: string) {
  return c.json(
    {
      errors: [{
        code: 'NOT_AN_APPROVAL',
        message: `This is an agent question; answer it at POST /api/v1/agent/questions/${id}/answer.`,
      }],
    },
    409,
  );
}

function validationError(c: Context<AppEnv>, error: z.ZodError) {
  return c.json(
    {
      errors: error.issues.map((issue) => ({
        code: 'VALIDATION',
        message: issue.message,
        path: issue.path.map(String),
      })),
    },
    400,
  );
}
