import { agentGoals, agentRuns, type Database } from '@lumibase/database';
import { and, desc, eq, inArray, sql, type SQL } from 'drizzle-orm';
import { agentGoalDeferralsTotal } from './agent-metrics';

/**
 * Deferral backoff of reconciler goals (security hardening, agent budgets).
 *
 * A run the write budget or the load guard said "not now" to is settled
 * `cancelled` with `stopReason: 'deferred'` (agent-run-worker.ts), and the
 * dispatcher re-issues it. Two bounds keep that from becoming a loop, and
 * neither is a block:
 *
 *  - the wait grows 1, 2, 4 … minutes up to an hour, measured from when the
 *    deferred run FINISHED, shortened by a per-goal jitter so goals deferred
 *    together do not all come back on the same tick;
 *  - the wait is stamped on the goal (`metadata.deferredUntil`) when the run is
 *    settled, so the dispatch query filters a waiting goal out IN SQL instead
 *    of fetching it into a slot and skipping it.
 *
 * A deferral never blocks the goal, however long the streak: a streak is the
 * shared counter or the load guard saying "not now", and blocking after one
 * turned a counter outage into a lock-out of every reconciler goal that only a
 * manual retry per goal ended (round 2, C-B1). The hourly cap already bounds
 * the cost — at most 24 runs per goal per day — and the goal resumes by itself
 * once the cause is gone. The streak is visible instead: `metadata.deferredStreak`
 * on the goal and `lumibase_agent_goal_deferrals_total`.
 *
 * Kept apart from goal-dispatch-service.ts because the worker writes the stamp
 * and the dispatcher imports the worker: one module both can import.
 */

/** Longest wait between two re-dispatches of a goal that keeps being deferred. */
export const MAX_DEFERRAL_BACKOFF_MS = 3_600_000;

/**
 * Runs read to measure a goal's deferral streak. Past it the streak shown on
 * the goal keeps counting from its stored value (see {@link recordGoalDeferral});
 * the backoff reaches its cap at seven, far inside it.
 */
export const DEFERRAL_STREAK_WINDOW = 24;

/** `metrics.stopReason` of a deferred run (`DEFERRED_STOP_REASON` in agent-run-worker.ts). */
export const DEFERRED_STOP_REASON_VALUE = 'deferred';

/** Largest share of a wait the jitter may take off. */
const JITTER_FRACTION = 0.25;

/**
 * How long a goal waits after its `streak`-th consecutive deferral: 1, 2, 4 …
 * minutes, at most an hour, minus up to a quarter for `jitter` in [0, 1).
 * Jitter only shortens, so the hour stays the ceiling.
 */
export function deferralBackoffMs(streak: number, jitter = 0): number {
  if (streak <= 0) return 0;
  const base = Math.min(MAX_DEFERRAL_BACKOFF_MS, 60_000 * 2 ** Math.min(streak - 1, 20));
  const j = Number.isFinite(jitter) ? Math.min(Math.max(jitter, 0), 0.999_999) : 0;
  return Math.round(base * (1 - JITTER_FRACTION * j));
}

/** Deterministic jitter in [0, 1) for one goal and streak (FNV-1a). */
export function deferralJitter(goalId: string, streak: number): number {
  let hash = 0x811c9dc5;
  const input = `${goalId}:${streak}`;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash / 0x1_0000_0000;
}

/** Leading deferred runs, newest first. */
export function deferredStreakOf(runs: ReadonlyArray<{ metrics: unknown }>): number {
  let streak = 0;
  for (const run of runs) {
    if (((run.metrics ?? {}) as Record<string, unknown>)['stopReason'] !== DEFERRED_STOP_REASON_VALUE) break;
    streak += 1;
  }
  return streak;
}

/**
 * "This goal is not waiting out a deferral", in SQL. ISO-8601 UTC strings from
 * `toISOString()` sort like the instants they name, so the comparison needs no
 * cast that a malformed value could make fail.
 */
export function notDeferred(now: Date): SQL {
  return sql`coalesce(${agentGoals.metadata}->>'deferredUntil', '') <= ${now.toISOString()}`;
}

/**
 * The streak shown on the goal: the measured one while it fits the window,
 * then one more than the stored value per deferral, so a long outage reads as
 * long instead of stopping at {@link DEFERRAL_STREAK_WINDOW}.
 */
export function visibleDeferredStreak(measured: number, stored: unknown, increment: boolean): number {
  if (measured < DEFERRAL_STREAK_WINDOW) return measured;
  const previous = typeof stored === 'number' && Number.isInteger(stored) && stored > 0 ? stored : 0;
  return Math.max(DEFERRAL_STREAK_WINDOW, increment ? previous + 1 : previous);
}

/**
 * Stamps `metadata.deferredUntil` and `metadata.deferredStreak`, or clears both
 * (`until` null); merged in SQL so no other key is lost.
 */
export async function stampDeferredUntil(
  db: Database,
  siteId: string,
  goalId: string,
  until: Date | null,
  streak = 0,
): Promise<void> {
  await db
    .update(agentGoals)
    .set({
      metadata: until
        ? sql`coalesce(${agentGoals.metadata}, '{}'::jsonb) || jsonb_build_object('deferredUntil', ${until.toISOString()}::text, 'deferredStreak', ${Math.max(1, Math.trunc(streak))}::int)`
        : sql`coalesce(${agentGoals.metadata}, '{}'::jsonb) - 'deferredUntil' - 'deferredStreak'`,
    })
    .where(and(eq(agentGoals.siteId, siteId), eq(agentGoals.id, goalId), inArray(agentGoals.status, ['open', 'in_progress'])));
}

/**
 * Records that `goalId`'s latest run was just deferred: stamps when it may be
 * dispatched again and how many deferrals in a row it has had, and counts it
 * (`lumibase_agent_goal_deferrals_total`, `backoff` = `growing` | `capped`; a
 * sustained `capped` rate is goals waiting out an outage at the hourly cap).
 *
 * Best-effort: a failed stamp only means the dispatcher computes the same wait
 * itself on its next look (`decideGoalAction`).
 */
export async function recordGoalDeferral(
  db: Database,
  siteId: string,
  goalId: string,
  now: Date = new Date(),
): Promise<void> {
  const runs = await db
    .select({ metrics: agentRuns.metrics })
    .from(agentRuns)
    .where(and(eq(agentRuns.siteId, siteId), eq(agentRuns.goalId, goalId)))
    .orderBy(desc(agentRuns.createdAt))
    .limit(DEFERRAL_STREAK_WINDOW);
  const streak = deferredStreakOf(runs);
  if (streak === 0) return;
  const wait = deferralBackoffMs(streak);
  agentGoalDeferralsTotal.inc({ backoff: wait >= MAX_DEFERRAL_BACKOFF_MS ? 'capped' : 'growing' });
  const [goal] = await db
    .select({ metadata: agentGoals.metadata })
    .from(agentGoals)
    .where(and(eq(agentGoals.siteId, siteId), eq(agentGoals.id, goalId)))
    .limit(1);
  const stored = ((goal?.metadata ?? {}) as Record<string, unknown>)['deferredStreak'];
  const until = new Date(now.getTime() + deferralBackoffMs(streak, deferralJitter(goalId, streak)));
  await stampDeferredUntil(db, siteId, goalId, until, visibleDeferredStreak(streak, stored, true));
}
