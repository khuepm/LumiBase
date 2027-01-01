import { agentGoals, agentRuns, type Database } from '@lumibase/database';
import { and, count, eq, inArray, isNull, sql } from 'drizzle-orm';
import { stableStringify } from './agent-artifact-service';
import type { AgentGoalRow, RunAccess } from './agent-run-read-service';
import { IN_FLIGHT_RUN_STATES } from './agent-run-service';
import { sha256Hex } from './api-key-token';

/**
 * Submitting agent goals from outside (#1116): a caller's own idempotency key
 * for a submission, and the bounds an agent-scoped API key submits under.
 */

/** Runs of one agent scope that may be unfinished at the same time. */
export const AGENT_SCOPE_MAX_IN_FLIGHT = 20;

/**
 * Budget keys an agent-scoped key may send. Each can only tighten a platform
 * limit. The harness also reads others from a budget (the hourly publish
 * ceiling, the length of the veto window) that would let a key loosen the
 * brakes on itself.
 */
export const AGENT_SCOPE_BUDGET_KEYS: ReadonlySet<string> = new Set(['maxToolCalls', 'maxWritesPerMinute', 'timeoutMs']);

/** Thrown inside the submitting transaction, so that nothing is written. */
export class AgentRunLimitError extends Error {
  constructor() {
    super(`This agent already has ${AGENT_SCOPE_MAX_IN_FLIGHT} unfinished runs. Wait for one to finish or cancel one.`);
    this.name = 'AgentRunLimitError';
  }
}

/**
 * What makes two submissions the same request: every accepted field except the
 * dispatch key itself. Computed before secrets are masked, so requests that
 * differ only in a secret do not count as one. Because the hash would then let
 * a reader test guesses of that secret, it never leaves the server
 * ({@link withoutFingerprint}).
 */
export function dispatchFingerprint(submission: Record<string, unknown>): Promise<string> {
  const { dispatchKey: _key, ...request } = submission;
  return sha256Hex(stableStringify(JSON.parse(JSON.stringify(request))));
}

const FINGERPRINT = 'dispatchFingerprint';

export function fingerprintMetadata(fingerprint: string | null): Record<string, string> {
  return fingerprint ? { [FINGERPRINT]: fingerprint } : {};
}

export function fingerprintOf(goal: Pick<AgentGoalRow, 'metadata'>): unknown {
  return (goal.metadata as Record<string, unknown> | null)?.[FINGERPRINT];
}

/** A goal row fit for a response. */
export function withoutFingerprint(goal: AgentGoalRow): AgentGoalRow {
  if (fingerprintOf(goal) === undefined) return goal;
  const { [FINGERPRINT]: _hash, ...metadata } = goal.metadata as Record<string, unknown>;
  return { ...goal, metadata };
}

/** What an agent-scoped key sees of its goal: no metadata, creator or lease columns. */
export function scopedGoal(goal: AgentGoalRow) {
  const { id, title, description, status, priority, successCriteria, dispatchKey, createdAt, updatedAt } = goal;
  return { id, title, description, status, priority, successCriteria, dispatchKey, createdAt, updatedAt };
}

export const goalForCaller = (access: RunAccess, goal: AgentGoalRow) =>
  access.kind === 'agent' ? scopedGoal(goal) : withoutFingerprint(goal);

export class AgentGoalDispatch {
  constructor(
    private readonly db: Database,
    private readonly siteId: string,
    /** Dispatch keys are private to the scope that used them; null is everyone else. */
    private readonly ownerAgent: string | null,
  ) {}

  /** The goal this owner already submitted under `dispatchKey`. */
  async find(dispatchKey: string): Promise<AgentGoalRow | null> {
    const [goal] = await this.db
      .select()
      .from(agentGoals)
      .where(
        and(
          eq(agentGoals.siteId, this.siteId),
          this.ownerAgent === null ? isNull(agentGoals.ownerAgent) : eq(agentGoals.ownerAgent, this.ownerAgent),
          eq(agentGoals.dispatchKey, dispatchKey),
        ),
      )
      .limit(1);
    return goal ?? null;
  }

  /**
   * Refuses a submission over the scope's bound. `tx` is the transaction that
   * goes on to write the run: the lock is held until it commits, so concurrent
   * submissions count one another.
   */
  async admit(tx: Database): Promise<void> {
    if (this.ownerAgent === null) return;
    const lock = `lumibase_agent_scope_runs:${this.siteId}:${this.ownerAgent}`;
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${lock}, 0))`);
    const [row] = await tx
      .select({ n: count() })
      .from(agentRuns)
      .innerJoin(agentGoals, and(eq(agentGoals.id, agentRuns.goalId), eq(agentGoals.siteId, this.siteId)))
      .where(
        and(
          eq(agentRuns.siteId, this.siteId),
          eq(agentGoals.ownerAgent, this.ownerAgent),
          inArray(agentRuns.status, IN_FLIGHT_RUN_STATES),
        ),
      );
    if (Number(row?.n ?? 0) >= AGENT_SCOPE_MAX_IN_FLIGHT) throw new AgentRunLimitError();
  }
}
