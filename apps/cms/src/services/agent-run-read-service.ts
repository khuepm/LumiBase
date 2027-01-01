import { agentApprovals, agentArtifacts, agentGoals, agentRuns, agentToolCalls, type Database } from '@lumibase/database';
import {
  decodeRunCursor,
  encodeRunCursor,
  meteredUsageSchema,
  RUN_OUTPUT_MAX_BYTES,
  RUN_RESULT_MAX_ARTIFACTS,
  RUN_RESULT_MAX_TOOL_CALLS,
  type GoalListQuery,
  type RunListQuery,
  type RunResultV1,
  type RunSummary,
  type WithheldReason,
} from '@lumibase/contracts';
import { and, asc, count, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { QUESTION_KIND } from './agent-question-service';
import { jsonNumber, tokensOf } from './agent-receipts-service';
import { IN_FLIGHT_RUN_STATES, maskSecrets, runsVisibleTo } from './agent-run-service';
import { CORE_SKILLS } from './ai-harness';

/**
 * Who is reading. An agent-scoped key sees the goals with its own
 * `owner_agent`, and their runs; an administrator sees the site.
 */
export type RunAccess = { kind: 'admin' } | { kind: 'agent'; scope: string; apiKeyId: string };

export type AgentRunRow = typeof agentRuns.$inferSelect;
export type AgentGoalRow = typeof agentGoals.$inferSelect;

/** The cursor names no row this caller can see. One error for every reason, so it is not an oracle. */
export class InvalidCursorError extends Error {
  constructor() {
    super('The cursor is not valid for this list. Start again without a cursor.');
    this.name = 'InvalidCursorError';
  }
}

export interface Page<T> {
  rows: T[];
  nextCursor: string | null;
}

export function stopReasonOf(run: Pick<AgentRunRow, 'metrics'>): string | null {
  const reason = (run.metrics as Record<string, unknown> | null)?.stopReason;
  return typeof reason === 'string' ? reason : null;
}

const iso = (value: Date) => value.toISOString();

/**
 * Read side of agent goals and runs (#1116). Every statement carries the site,
 * and for an agent-scoped key the owner, in its WHERE clause; nothing is
 * filtered after it has been read.
 */
export class AgentRunReadService {
  constructor(
    private readonly db: Database,
    private readonly siteId: string,
  ) {}

  /**
   * Restricts goals to the caller's own. On `owner_agent` and never on
   * `assignee_agent`, which callers of `POST /goals` choose freely.
   */
  private ownGoal(access: RunAccess): SQL | undefined {
    return access.kind === 'agent' ? eq(agentGoals.ownerAgent, access.scope) : undefined;
  }

  private ownRun(access: RunAccess): SQL | undefined {
    return runsVisibleTo(this.db, this.siteId, access);
  }

  async getRun(access: RunAccess, runId: string): Promise<AgentRunRow | null> {
    const [run] = await this.db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.siteId, this.siteId), eq(agentRuns.id, runId), this.ownRun(access)))
      .limit(1);
    return run ?? null;
  }

  async listRuns(access: RunAccess, query: RunListQuery): Promise<Page<AgentRunRow>> {
    const visible = and(eq(agentRuns.siteId, this.siteId), this.ownRun(access));
    let after: SQL | undefined;
    if (query.cursor !== undefined) {
      const id = decodeRunCursor(query.cursor);
      const [position] = id
        ? await this.db
            .select({ at: sql<string>`${agentRuns.createdAt}::text` })
            .from(agentRuns)
            .where(and(visible, eq(agentRuns.id, id)))
            .limit(1)
        : [];
      if (!position) throw new InvalidCursorError();
      after = sql`(${agentRuns.createdAt}, ${agentRuns.id}) < (${position.at}::timestamp, ${id})`;
    }
    const rows = await this.db
      .select()
      .from(agentRuns)
      .where(
        and(
          visible,
          query.goalId ? eq(agentRuns.goalId, query.goalId) : undefined,
          query.status.length > 0 ? inArray(agentRuns.status, query.status) : undefined,
          query.stopReason ? sql`${agentRuns.metrics}->>'stopReason' = ${query.stopReason}` : undefined,
          after,
        ),
      )
      .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
      .limit(query.limit + 1);
    return page(rows, query.limit);
  }

  async getGoal(access: RunAccess, goalId: string): Promise<AgentGoalRow | null> {
    const [goal] = await this.db
      .select()
      .from(agentGoals)
      .where(and(eq(agentGoals.siteId, this.siteId), eq(agentGoals.id, goalId), this.ownGoal(access)))
      .limit(1);
    return goal ?? null;
  }

  async listGoals(access: RunAccess, query: GoalListQuery): Promise<Page<AgentGoalRow>> {
    const visible = and(eq(agentGoals.siteId, this.siteId), this.ownGoal(access));
    let after: SQL | undefined;
    if (query.cursor !== undefined) {
      const id = decodeRunCursor(query.cursor);
      const [position] = id
        ? await this.db
            .select({ at: sql<string>`${agentGoals.createdAt}::text` })
            .from(agentGoals)
            .where(and(visible, eq(agentGoals.id, id)))
            .limit(1)
        : [];
      if (!position) throw new InvalidCursorError();
      after = sql`(${agentGoals.createdAt}, ${agentGoals.id}) < (${position.at}::timestamp, ${id})`;
    }
    const rows = await this.db
      .select()
      .from(agentGoals)
      .where(
        and(
          visible,
          query.dispatchKey ? eq(agentGoals.dispatchKey, query.dispatchKey) : undefined,
          query.status ? eq(agentGoals.status, query.status) : undefined,
          after,
        ),
      )
      .orderBy(desc(agentGoals.createdAt), desc(agentGoals.id))
      .limit(query.limit + 1);
    return page(rows, query.limit);
  }

  /** The newest run of a goal the caller has already been allowed to read. */
  async latestRun(goalId: string): Promise<AgentRunRow | null> {
    const [run] = await this.db
      .select()
      .from(agentRuns)
      .where(and(eq(agentRuns.siteId, this.siteId), eq(agentRuns.goalId, goalId)))
      .orderBy(desc(agentRuns.createdAt), desc(agentRuns.id))
      .limit(1);
    return run ?? null;
  }

  /** {@link RunSummary} of runs the caller has already been allowed to read. */
  async summarize(runs: AgentRunRow[]): Promise<RunSummary[]> {
    if (runs.length === 0) return [];
    const ids = runs.map((run) => run.id);
    const [calls, pending] = await Promise.all([
      this.db
        .select({ runId: agentToolCalls.runId, n: count() })
        .from(agentToolCalls)
        .where(and(eq(agentToolCalls.siteId, this.siteId), inArray(agentToolCalls.runId, ids)))
        .groupBy(agentToolCalls.runId),
      this.db
        .select({ runId: agentApprovals.runId, question: sql<boolean>`${agentApprovals.kind} = ${QUESTION_KIND}`, n: count() })
        .from(agentApprovals)
        .where(
          and(
            eq(agentApprovals.siteId, this.siteId),
            inArray(agentApprovals.runId, ids),
            eq(agentApprovals.status, 'pending'),
          ),
        )
        .groupBy(agentApprovals.runId, agentApprovals.kind),
    ]);
    const pendingOf = (runId: string, question: boolean) =>
      pending.filter((row) => row.runId === runId && row.question === question).reduce((sum, row) => sum + row.n, 0);
    return runs.map((run) => ({
      id: run.id,
      goalId: run.goalId,
      agentName: run.agentName,
      status: run.status,
      stopReason: stopReasonOf(run),
      risk: run.risk,
      error: run.error,
      retryOfRunId: run.retryOfRunId,
      provider: run.provider,
      model: run.model,
      createdAt: iso(run.createdAt),
      startedAt: iso(run.startedAt),
      finishedAt: run.finishedAt ? iso(run.finishedAt) : null,
      updatedAt: iso(run.updatedAt),
      terminal: !IN_FLIGHT_RUN_STATES.includes(run.status),
      counts: {
        toolCalls: calls.find((row) => row.runId === run.id)?.n ?? 0,
        pendingApprovals: pendingOf(run.id, false),
        pendingQuestions: pendingOf(run.id, true),
      },
    }));
  }

  /**
   * The result payload, or null when the caller has no such run. The run is
   * read last: a payload that says `complete` never carries tool calls older
   * than the state it reports.
   */
  async runResult(access: RunAccess, runId: string): Promise<RunResultV1 | null> {
    const visible = await this.getRun(access, runId);
    if (!visible) return null;
    const [goal, calls, [reported], decisions, artifacts] = await Promise.all([
      this.getGoal(access, visible.goalId),
      this.db
        .select()
        .from(agentToolCalls)
        .where(and(eq(agentToolCalls.siteId, this.siteId), eq(agentToolCalls.runId, runId)))
        .orderBy(asc(agentToolCalls.createdAt), asc(agentToolCalls.id))
        .limit(RUN_RESULT_MAX_TOOL_CALLS + 1),
      this.db
        .select({
          tokens: sql<string>`coalesce(sum(${tokensOf}), 0)`,
          usd: sql<string>`coalesce(sum(${jsonNumber(agentToolCalls.cost, 'usd')}), 0)`,
        })
        .from(agentToolCalls)
        .where(and(eq(agentToolCalls.siteId, this.siteId), eq(agentToolCalls.runId, runId))),
      this.db
        .select({
          id: agentApprovals.id,
          kind: agentApprovals.kind,
          status: agentApprovals.status,
          createdAt: agentApprovals.createdAt,
          expiresAt: agentApprovals.expiresAt,
          decidedAt: agentApprovals.decidedAt,
        })
        .from(agentApprovals)
        .where(and(eq(agentApprovals.siteId, this.siteId), eq(agentApprovals.runId, runId)))
        .orderBy(asc(agentApprovals.createdAt), asc(agentApprovals.id)),
      this.db
        .select()
        .from(agentArtifacts)
        .where(and(eq(agentArtifacts.siteId, this.siteId), eq(agentArtifacts.runId, runId)))
        .orderBy(asc(agentArtifacts.createdAt), asc(agentArtifacts.id))
        .limit(RUN_RESULT_MAX_ARTIFACTS + 1),
    ]);
    const run = await this.getRun(access, runId);
    if (!run || !goal) return null;
    const [summary] = await this.summarize([run]);
    const withheld = withheldFrom(access, run);
    const metered = meteredUsageSchema.safeParse((run.metrics as Record<string, unknown> | null)?.usage);
    const decision = (row: (typeof decisions)[number]) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      createdAt: iso(row.createdAt),
      expiresAt: row.expiresAt ? iso(row.expiresAt) : null,
      decidedAt: row.decidedAt ? iso(row.decidedAt) : null,
    });
    return {
      schemaVersion: 1,
      complete: summary!.terminal,
      run: summary!,
      goal: {
        id: goal.id,
        title: goal.title,
        status: goal.status,
        dispatchKey: goal.dispatchKey,
        successCriteria: goal.successCriteria,
      },
      toolCalls: calls.slice(0, RUN_RESULT_MAX_TOOL_CALLS).map((call) => {
        const callWithheld = withheld ?? callWithheldFrom(access, call);
        return {
          id: call.id,
          toolName: call.toolName,
          status: call.status,
          risk: call.risk,
          input: callWithheld ? null : readable(call.input),
          output: callWithheld ? null : readable(call.output),
          outputWithheld: callWithheld,
          error: call.error,
          approvalId: call.approvalId,
          latencyMs: call.latencyMs,
          createdAt: iso(call.createdAt),
          finishedAt: call.finishedAt ? iso(call.finishedAt) : null,
        };
      }),
      approvals: decisions.filter((row) => row.kind !== QUESTION_KIND).map(decision),
      questions: decisions.filter((row) => row.kind === QUESTION_KIND).map(decision),
      artifacts: artifacts.slice(0, RUN_RESULT_MAX_ARTIFACTS).map((artifact) => ({
        id: artifact.id,
        type: artifact.type,
        title: artifact.title,
        status: artifact.status,
        hash: artifact.hash,
        version: artifact.version,
        content: withheld ? null : readable(artifact.content),
        contentWithheld: withheld,
      })),
      usage: {
        metered: metered.success ? metered.data : null,
        reported: { source: 'skill_report', tokens: Number(reported?.tokens ?? 0), usd: Number(reported?.usd ?? 0) },
      },
      truncated: {
        toolCalls: calls.length > RUN_RESULT_MAX_TOOL_CALLS,
        artifacts: artifacts.length > RUN_RESULT_MAX_ARTIFACTS,
      },
    };
  }
}

/**
 * Whether tool inputs, outputs and artifact contents are kept from the caller.
 *
 * A run holds what its executing principal could read. An agent-scoped key gets
 * that only for runs executed under its own scope: a goal it owns may have been
 * retried by an administrator, with an administrator's rights.
 */
export function withheldFrom(
  access: RunAccess,
  run: Pick<AgentRunRow, 'principalAgentScope'>,
): WithheldReason | null {
  if (access.kind === 'admin') return null;
  return run.principalAgentScope === access.scope ? null : 'executed_by_other_principal';
}

/**
 * A call that needed approval is shown to an agent-scoped key only when it ran a
 * skill defined by Core. For any other tool the payload makes no statement about
 * whose rights shaped the output, so it withholds it.
 */
export function callWithheldFrom(
  access: RunAccess,
  call: Pick<typeof agentToolCalls.$inferSelect, 'approvalId' | 'toolName'>,
): WithheldReason | null {
  if (access.kind === 'admin' || call.approvalId === null) return null;
  return Object.hasOwn(CORE_SKILLS, call.toolName) ? null : 'approved_non_core_tool';
}

/** A stored value as the payload returns it: masked again (rows can predate a masking rule) and bounded. */
function readable(value: unknown): unknown {
  const masked = maskSecrets(value);
  const bytes = new TextEncoder().encode(JSON.stringify(masked) ?? '').length;
  return bytes > RUN_OUTPUT_MAX_BYTES ? { truncated: true, bytes } : masked;
}

function page<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const kept = rows.slice(0, limit);
  return { rows: kept, nextCursor: rows.length > limit ? encodeRunCursor(kept[kept.length - 1]!.id) : null };
}
