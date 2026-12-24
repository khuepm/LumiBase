import { z } from 'zod';
import { and, desc, eq, inArray } from 'drizzle-orm';
import {
  applyConditionUpgrade,
  flowNodePosition,
  validateGraph,
  type ConditionUpgradeAction,
  type FlowGraph as SharedFlowGraph,
  type GraphWarning,
} from '@lumibase/contracts';
import { flowRevisions, flows, type Database } from '@lumibase/database';
import { patchSchema } from '../utils/patch-schema';
import { FLOW_MAX_NODES, listOperations } from './flow-service';
import { isValidCron, nextCronRun } from './flow-scheduler';

export const flowSchema = z.object({
  name: z.string().min(1),
  description: z.string().optional(),
  status: z.enum(['active', 'inactive', 'draft']).default('draft'),
  triggerType: z.enum(['webhook', 'event', 'schedule', 'manual']),
  triggerOptions: z.record(z.string(), z.unknown()).default({}),
  graph: z.object({
    entry: z.string().optional(),
    nodes: z
      .array(
        z.object({
          id: z.string(),
          key: z.string(),
          options: z.record(z.string(), z.unknown()).optional(),
          next: z.string().nullable().optional(),
          onError: z.string().nullable().optional(),
          // Explicit branches (J10, #517): branch key → node id, null ends the run.
          branches: z.record(z.string().regex(/^[A-Za-z0-9_-]{1,64}$/), z.string().nullable()).optional(),
          // Editor coordinates (B116); the runner ignores them.
          position: flowNodePosition.optional(),
        }),
      )
      .max(FLOW_MAX_NODES)
      .default([]),
  }),
});

/** The version a writer read: the flow's `updatedAt`, exactly as the API returned it. */
export const flowVersion = z.iso.datetime({ offset: true });

/** `PATCH /flows/:id`. Without `baseUpdatedAt` the write is last-one-wins, as before E06. */
export const flowPatchSchema = patchSchema(flowSchema.extend({ baseUpdatedAt: flowVersion.optional() }));

/** What a read surface shows instead of a webhook token. Never a valid token to store. */
export const MASKED_FLOW_TOKEN = '***';

/** Operations whose result only means something through explicit branches. */
export const BRANCHING_OPERATIONS = ['ai:decision'];

/**
 * Graph gate (visual-flow-builder Req 5.2): an `active` flow must have a
 * structurally valid graph. Drafts may be saved mid-edit with errors so the
 * editor can persist work-in-progress.
 */
export function graphErrorsForSave(status: string | undefined, graph: SharedFlowGraph | undefined) {
  if (status !== 'active' || !graph) return null;
  const result = validateGraph(graph, listOperations().map((o) => o.key), { branchingKeys: BRANCHING_OPERATIONS });
  return result.ok ? null : result.errors;
}

/**
 * Cron gate for schedule-triggered flows (visual-flow-builder Req 2.3): a
 * provided cron must parse, an *active* schedule flow must have one, and
 * `next_run_at` is (re)computed on save so the sweep picks the flow up.
 */
export function cronCheckForSave(
  triggerType: string | undefined,
  status: string | undefined,
  triggerOptions: Record<string, unknown> | undefined,
): { error?: { code: string; message: string }; nextRunAt: Date | null } {
  if (triggerType !== 'schedule') return { nextRunAt: null };
  const cron = (triggerOptions as { cron?: unknown } | undefined)?.cron;
  if (cron !== undefined && !isValidCron(cron)) {
    return { error: { code: 'CRON_INVALID', message: 'triggerOptions.cron is not a valid cron expression.' }, nextRunAt: null };
  }
  if (status === 'active') {
    if (!isValidCron(cron)) {
      return { error: { code: 'CRON_REQUIRED', message: 'An active schedule flow requires triggerOptions.cron.' }, nextRunAt: null };
    }
    return { nextRunAt: nextCronRun(cron, new Date()) };
  }
  return { nextRunAt: null };
}

export interface FlowSaveIssue {
  code: string;
  message: string;
  nodeId?: string;
}

export class FlowSaveError extends Error {
  constructor(
    readonly errors: FlowSaveIssue[],
    readonly status: 400 | 404 | 409 = 400,
  ) {
    super(errors.map((error) => `${error.code}: ${error.message}`).join('; '));
  }
}

/** Findings that never block a save (Req 7). `[]` for a graph the runner cannot read. */
export function graphWarnings(graph: unknown): GraphWarning[] {
  if (!graph || !Array.isArray((graph as { nodes?: unknown }).nodes)) return [];
  return validateGraph(graph as SharedFlowGraph, listOperations().map((o) => o.key), {
    branchingKeys: BRANCHING_OPERATIONS,
  }).warnings;
}

interface FlowState {
  status: string;
  triggerType: string;
  triggerOptions: unknown;
  graph: unknown;
}

/** The gates every stored flow state passes, whoever writes it. Returns its `nextRunAt`. */
function assertSavable(state: FlowState): Date | null {
  const options = (state.triggerOptions ?? {}) as Record<string, unknown>;
  // Someone sent a masked read back: storing it would make the token public.
  if (options.token === MASKED_FLOW_TOKEN) {
    throw new FlowSaveError([
      { code: 'VALIDATION', message: 'triggerOptions.token is the masked placeholder, not a token.' },
    ]);
  }
  const graphErrors = graphErrorsForSave(state.status, state.graph as SharedFlowGraph);
  if (graphErrors) {
    throw new FlowSaveError(graphErrors.map((e) => ({ code: `GRAPH_${e.code}`, message: e.message, nodeId: e.nodeId })));
  }
  const cron = cronCheckForSave(state.triggerType, state.status, options);
  if (cron.error) throw new FlowSaveError([cron.error]);
  return cron.nextRunAt;
}

/** Both REST and governed skills must enter through this write boundary. */
export async function createFlowRecord(db: Database, siteId: string, raw: unknown) {
  const input = flowSchema.parse(raw);
  const nextRunAt = assertSavable(input);
  const [row] = await db.insert(flows).values({ siteId, ...input, nextRunAt }).returning();
  return row;
}

type FlowRow = typeof flows.$inferSelect;

/** Revisions kept per flow (Req 6.6). */
export const FLOW_REVISIONS_KEPT = 50;

export interface FlowAuthor {
  type: 'human' | 'agent';
  userId?: string | null;
  approvalId?: string | null;
}

export interface FlowWriteResult {
  flow: FlowRow;
  revisionId: string;
  warnings: GraphWarning[];
}

/** The before-image of a flow, WITHOUT its webhook token: history must not keep a rotated secret. */
function snapshotOf(flow: FlowRow) {
  const { token: _token, ...triggerOptions } = (flow.triggerOptions ?? {}) as Record<string, unknown>;
  return {
    name: flow.name,
    description: flow.description,
    status: flow.status,
    triggerType: flow.triggerType,
    triggerOptions,
    graph: flow.graph,
  };
}

/**
 * The ONE write path of an existing flow: REST, skills, upgrade and revert.
 * In one transaction it locks the row, compares the version the caller read,
 * applies the save gates to the EFFECTIVE state (a patch that activates a flow
 * with a broken stored graph must fail too), stores the before-image and prunes
 * old ones.
 */
async function writeFlow(
  db: Database,
  siteId: string,
  id: string,
  write: { baseUpdatedAt?: string; reason: 'update' | 'upgrade' | 'revert'; author: FlowAuthor },
  change: (current: FlowRow, tx: Database) => Promise<Partial<FlowRow>> | Partial<FlowRow>,
): Promise<FlowWriteResult> {
  return db.transaction(async (rawTx) => {
    const tx = rawTx as unknown as Database;
    const [current] = await tx
      .select()
      .from(flows)
      .where(and(eq(flows.id, id), eq(flows.siteId, siteId)))
      .for('update');
    if (!current) throw new FlowSaveError([{ code: 'NOT_FOUND', message: 'Flow not found' }], 404);
    // In JS, not SQL: `defaultNow()` stores microseconds, a client only has milliseconds.
    if (write.baseUpdatedAt !== undefined && Date.parse(write.baseUpdatedAt) !== current.updatedAt.getTime()) {
      throw new FlowSaveError(
        [{ code: 'FLOW_VERSION_CONFLICT', message: `Flow changed since ${write.baseUpdatedAt}. Read it again and retry.` }],
        409,
      );
    }
    const patch = await change(current, tx);
    const next = { ...current, ...patch };
    const nextRunAt = assertSavable(next);
    // Strictly increasing, so two writes in one millisecond are two versions.
    const updatedAt = new Date(Math.max(Date.now(), (current.updatedAt?.getTime() ?? 0) + 1));

    const [revision] = await tx
      .insert(flowRevisions)
      .values({
        siteId,
        flowId: id,
        snapshot: snapshotOf(current),
        reason: write.reason,
        authorType: write.author.type,
        userId: write.author.userId ?? null,
        approvalId: write.author.approvalId ?? null,
        createdAt: updatedAt,
      })
      .returning({ id: flowRevisions.id });
    const [flow] = await tx
      .update(flows)
      .set({ ...patch, nextRunAt, updatedAt })
      .where(and(eq(flows.id, id), eq(flows.siteId, siteId)))
      .returning();
    const stale = await tx
      .select({ id: flowRevisions.id })
      .from(flowRevisions)
      .where(and(eq(flowRevisions.siteId, siteId), eq(flowRevisions.flowId, id)))
      .orderBy(desc(flowRevisions.createdAt), desc(flowRevisions.id))
      .offset(FLOW_REVISIONS_KEPT);
    if (stale.length > 0) {
      await tx.delete(flowRevisions).where(
        and(eq(flowRevisions.siteId, siteId), inArray(flowRevisions.id, stale.map((r) => r.id))),
      );
    }
    return { flow: flow!, revisionId: revision!.id, warnings: graphWarnings(flow!.graph) };
  });
}

/** Apply a patch already validated by {@link flowPatchSchema}. */
export async function updateFlowRecord(
  db: Database,
  siteId: string,
  id: string,
  input: { patch: z.output<typeof flowPatchSchema>; author: FlowAuthor },
): Promise<FlowWriteResult> {
  const { baseUpdatedAt, ...patch } = input.patch;
  return writeFlow(db, siteId, id, { baseUpdatedAt, reason: 'update', author: input.author }, () => patch);
}

export interface ConditionUpgradeChoice {
  nodeId: string;
  action: ConditionUpgradeAction;
}

/** Give legacy conditions explicit branches, one stated choice per node (D7: never guessed). */
export async function upgradeFlowRecord(
  db: Database,
  siteId: string,
  id: string,
  input: { baseUpdatedAt: string; choices: ConditionUpgradeChoice[]; author: FlowAuthor },
): Promise<FlowWriteResult> {
  const { baseUpdatedAt, author, choices } = input;
  return writeFlow(db, siteId, id, { baseUpdatedAt, reason: 'upgrade', author }, (current) => {
    const upgraded = applyConditionUpgrade(current.graph as SharedFlowGraph, choices);
    if (upgraded.error) throw new FlowSaveError([upgraded.error]);
    return { graph: upgraded.graph };
  });
}

/**
 * Put a flow back to a stored before-image. The CURRENT webhook token stays:
 * the snapshot has none, and undoing an edit must not undo a rotation.
 */
export async function revertFlowRecord(
  db: Database,
  siteId: string,
  id: string,
  input: { baseUpdatedAt: string; revisionId: string; author: FlowAuthor },
): Promise<FlowWriteResult> {
  const { baseUpdatedAt, author, revisionId } = input;
  return writeFlow(db, siteId, id, { baseUpdatedAt, reason: 'revert', author }, async (current, tx) => {
    const [revision] = await tx
      .select({ snapshot: flowRevisions.snapshot })
      .from(flowRevisions)
      .where(
        and(eq(flowRevisions.id, revisionId), eq(flowRevisions.flowId, id), eq(flowRevisions.siteId, siteId)),
      );
    if (!revision) {
      throw new FlowSaveError([{ code: 'FLOW_REVISION_NOT_FOUND', message: 'Revision not found' }], 404);
    }
    const snapshot = revision.snapshot as ReturnType<typeof snapshotOf>;
    const token = (current.triggerOptions as { token?: unknown } | null)?.token;
    return {
      name: snapshot.name,
      description: snapshot.description,
      status: snapshot.status,
      triggerType: snapshot.triggerType,
      triggerOptions: { ...snapshot.triggerOptions, ...(token === undefined ? {} : { token }) },
      graph: snapshot.graph,
    };
  });
}

export async function readFlowRecord(db: Database, siteId: string, id: string): Promise<FlowRow> {
  const [flow] = await db
    .select()
    .from(flows)
    .where(and(eq(flows.id, id), eq(flows.siteId, siteId)));
  if (!flow) throw new FlowSaveError([{ code: 'NOT_FOUND', message: 'Flow not found' }], 404);
  return flow;
}

/** Newest first, metadata only: a snapshot can hold headers and addresses. */
export async function listFlowRevisionRecords(db: Database, siteId: string, flowId: string, limit = FLOW_REVISIONS_KEPT) {
  await readFlowRecord(db, siteId, flowId);
  return db
    .select({
      id: flowRevisions.id,
      flowId: flowRevisions.flowId,
      reason: flowRevisions.reason,
      authorType: flowRevisions.authorType,
      userId: flowRevisions.userId,
      approvalId: flowRevisions.approvalId,
      createdAt: flowRevisions.createdAt,
    })
    .from(flowRevisions)
    .where(and(eq(flowRevisions.siteId, siteId), eq(flowRevisions.flowId, flowId)))
    .orderBy(desc(flowRevisions.createdAt), desc(flowRevisions.id))
    .limit(Math.min(limit, FLOW_REVISIONS_KEPT));
}
