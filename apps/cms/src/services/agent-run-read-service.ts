import { agentApprovals, agentGoals, agentRuns, agentToolCalls, type Database } from '@lumibase/database';
import {
  decodeRunCursor,
  encodeRunCursor,
  type GoalListQuery,
  type RunListQuery,
  type RunSummary,
} from '@lumibase/contracts';
import { and, count, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { QUESTION_KIND } from './agent-question-service';
import { IN_FLIGHT_RUN_STATES } from './agent-run-service';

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

  /** Restricts runs to those of the caller's own goals. */
  private ownRun(access: RunAccess): SQL | undefined {
    if (access.kind !== 'agent') return undefined;
    return inArray(
      agentRuns.goalId,
      this.db
        .select({ id: agentGoals.id })
        .from(agentGoals)
        .where(and(eq(agentGoals.siteId, this.siteId), this.ownGoal(access))),
    );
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
}

function page<T extends { id: string }>(rows: T[], limit: number): Page<T> {
  const kept = rows.slice(0, limit);
  return { rows: kept, nextCursor: rows.length > limit ? encodeRunCursor(kept[kept.length - 1]!.id) : null };
}
