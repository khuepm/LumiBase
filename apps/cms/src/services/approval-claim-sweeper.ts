import { activity, agentApprovals, agentRuns, agentToolCalls, aiApprovals, type Database } from '@lumibase/database';
import { and, asc, eq, gt, inArray, isNotNull, lt, lte, notExists, sql, type SQL } from 'drizzle-orm';
import { siteScopeWhere, type SiteScope } from '../platform/site-scope';
import type { AgentNotificationInput } from '../modules/notifications/agent-notifications';
import { agentRunsTotal, metricAgent, observeApprovalDecision } from './agent-metrics';

/**
 * Releases approval claims abandoned by a dead process (#453).
 *
 * Deciding an approval is claim → execute → finalize: the claim moves the row
 * to `deciding` so exactly one decision can execute it (the read-then-act
 * alternative lets two decisions both run the action). Every path that does
 * not complete releases the claim itself — a failing skill, a kill switch, a
 * cancellation, a thrown error.
 *
 * What no in-process handler can cover is the process dying mid-execution: a
 * crash, an OOM kill, a Worker eviction, a deploy that rolls the pod. The row
 * then stays `deciding` forever, and because Mission Control's inbox filters
 * on `status === 'pending'` it also stops being visible to the operator — the
 * worst combination: stuck AND invisible.
 *
 * This sweep is the safety net, deliberately shaped like `veto-commit-worker`:
 * a periodic pass that only ever undoes a claim older than the window, and
 * only from `deciding`, so it can never touch a live execution or override a
 * real decision.
 *
 * ## Why the sweep quarantines instead of releasing
 *
 * A crash says "no decision was recorded", NOT "nothing happened". The process
 * died at an unknown point, so the action may have run, partially run, or not
 * at all — and no side effect is undone here.
 *
 * An earlier version returned these rows to `pending`, which put them straight
 * back in the inbox where an ordinary approval re-ran the action. That defeats
 * the whole point of the `failed` outcome the in-process paths use: a fault the
 * process SURVIVED is quarantined, while a crash — strictly less knowable —
 * would have been waved through fifteen minutes later.
 *
 * So a swept claim lands in `failed`, exactly where a touched-service failure
 * lands, and rejoins normal work only through
 * `POST /agent/approvals/:id/reopen` after a human verifies what happened.
 *
 * Elapsed time is not evidence the abandoned work stopped: a JavaScript
 * timeout rejects a promise, it does not cancel the handler behind it, and a
 * crashed process may have left an in-flight request at an external provider.
 * The window bounds how long we WAIT, never what we conclude.
 */

/**
 * How long a claim may be held before the sweep treats it as abandoned.
 *
 * Generous on purpose. A claim is held for exactly one skill execution, which
 * is seconds; fifteen minutes is far beyond a slow LLM-backed skill or a
 * stalled HTTP call, so a live execution is never released out from under
 * itself. The cost of waiting is that a genuinely crashed claim stays hidden
 * from the inbox a little longer — much cheaper than racing a running action.
 */
export const CLAIM_STALE_AFTER_MS = 15 * 60_000;

/** Cap per pass so one sweep cannot hold a long transaction over the table. */
const SWEEP_BATCH_SIZE = 100;

export interface ApprovalClaimSweepDeps {
  db: Database;
  /** Sites this pass may touch (#1110); `undefined` = every site. */
  scope?: SiteScope;
}

export interface QuarantinedClaim {
  approvalId: string;
  siteId: string;
  /** How long the claim had been held, in ms — useful when triaging a crash. */
  heldForMs: number;
}

/**
 * Quarantines every claim older than `staleAfterMs`. System-level, cross-site,
 * like the veto sweep: each row is handled within its own site scope.
 *
 * Returns what it quarantined so a caller can log or alert on it. Safe to run
 * concurrently with itself and with live decisions — each write is a
 * conditional update guarded on `deciding` plus the same stale deadline, so a
 * claim that was renewed or finalized in the meantime is left alone.
 */
export async function sweepStaleApprovalClaims(
  deps: ApprovalClaimSweepDeps,
  now = new Date(),
  staleAfterMs = CLAIM_STALE_AFTER_MS,
): Promise<QuarantinedClaim[]> {
  const deadline = new Date(now.getTime() - staleAfterMs);

  const stale = await deps.db
    .select({
      id: agentApprovals.id,
      siteId: agentApprovals.siteId,
      decidedAt: agentApprovals.decidedAt,
      decidedBy: agentApprovals.decidedBy,
    })
    .from(agentApprovals)
    .where(
      and(
        eq(agentApprovals.status, 'deciding'),
        lt(agentApprovals.decidedAt, deadline),
        siteScopeWhere(agentApprovals.siteId, deps.scope),
      ),
    )
    .orderBy(asc(agentApprovals.decidedAt))
    .limit(SWEEP_BATCH_SIZE);

  const quarantined: QuarantinedClaim[] = [];

  for (const row of stale) {
    const heldForMs = row.decidedAt ? now.getTime() - row.decidedAt.getTime() : 0;

    // Quarantine + audit commit together. Split, a failing audit insert would
    // leave a row marked `failed` with no record of why it was interrupted —
    // and the reopen decision depends on exactly that record. Duck-typed so the
    // fake-DB suites, which have no `transaction`, still exercise the path.
    const withTx = deps.db as Database & {
      transaction?: <T>(cb: (tx: Database) => Promise<T>) => Promise<T>;
    };

    const quarantineOne = async (tx: Database): Promise<boolean> => {
      // Guarded on both `deciding` and the stale deadline: if the claim holder
      // finalized, released, or re-claimed the row since the SELECT above, this
      // affects zero rows and the sweep moves on. That is what makes the sweep
      // safe to run against live traffic.
      const undone = await tx
        .update(agentApprovals)
        .set({
          // `failed`, not `pending`: a crashed execution is at least as
          // ambiguous as one that failed in-process, so it goes through the
          // same explicit reopen gate rather than back into the inbox as
          // ordinary work.
          status: 'failed',
          decisionReason:
            'execution was interrupted (claim abandoned); the side effect is unknown. ' +
            'Verify before reopening.',
        })
        .where(
          and(
            eq(agentApprovals.id, row.id),
            eq(agentApprovals.siteId, row.siteId),
            eq(agentApprovals.status, 'deciding'),
            lt(agentApprovals.decidedAt, deadline),
          ),
        )
        .returning({ id: agentApprovals.id });

      if (undone.length === 0) return false;

      await tx.insert(activity).values({
        siteId: row.siteId,
        action: 'approval.claim_quarantined',
        payload: {
          approvalId: row.id,
          claimedBy: row.decidedBy,
          heldForMs,
          staleAfterMs,
          // Stated explicitly because it drives what a human should do next.
          note:
            'Execution was interrupted; the action may or may not have run. ' +
            'Verify the intended side effect, then reopen the approval to retry.',
        },
      });
      return true;
    };

    const didQuarantine =
      typeof withTx.transaction === 'function'
        ? await withTx.transaction(quarantineOne)
        : await quarantineOne(deps.db);

    if (didQuarantine) {
      quarantined.push({ approvalId: row.id, siteId: row.siteId, heldForMs });
    }
  }

  return quarantined;
}

export const APPROVAL_EXPIRED_STOP_REASON = 'approval_expired';

export interface ExpiredApproval {
  approvalId: string;
  siteId: string;
  runId: string;
  /** Whether this was the last approval its run was waiting for. */
  runFailed: boolean;
}

/**
 * Closes approvals nobody decided before their deadline.
 *
 * Expiring and deciding are conditional updates on the same `pending` row, so
 * exactly one of them happens. A claimed (`deciding`) row is never touched: a
 * claim taken in time runs to its end. Nothing here executes an action.
 *
 * Approvals close to their deadline are announced once first, through `notify`.
 *
 * Cross-site like the other sweeps, one transaction per approval; one failure
 * does not stop the rest, and the function never throws. The batch is shared
 * out between the sites that have work (see `approvalsBySiteTurn`).
 */
export async function sweepExpiredApprovals(deps: {
  db: Database;
  notify?: (siteId: string, input: AgentNotificationInput) => void | Promise<void>;
  now?: () => Date;
  limit?: number;
  /** Sites this pass may touch (#1110); `undefined` = every site. */
  scope?: SiteScope;
}): Promise<ExpiredApproval[]> {
  const now = deps.now?.() ?? new Date();
  const swept: ExpiredApproval[] = [];
  await announceExpiringApprovals(deps, now);
  let due: Array<{ id: string; siteId: string }>;
  try {
    due = await approvalsBySiteTurn(
      deps.db,
      and(
        eq(agentApprovals.kind, 'approval'),
        eq(agentApprovals.status, 'pending'),
        lte(agentApprovals.expiresAt, now),
        siteScopeWhere(agentApprovals.siteId, deps.scope),
      ),
      deps.limit,
    );
  } catch (error) {
    console.error('[approval-expiry-sweep] scan failed', error instanceof Error ? error.message : String(error));
    return swept;
  }
  for (const row of due) {
    try {
      const expired = await expireApproval(deps.db, row.siteId, row.id, now);
      if (expired) swept.push(expired);
    } catch (error) {
      console.error(
        '[approval-expiry-sweep] expire failed',
        JSON.stringify({ siteId: row.siteId, approvalId: row.id, error: error instanceof Error ? error.message : String(error) }),
      );
    }
  }
  return swept;
}

const HOUR_MS = 3_600_000;

/**
 * Pending approvals matching `where`, taken one per site in turn: every site's
 * oldest deadline first, then every site's second, and so on up to the batch.
 * A plain `ORDER BY expires_at LIMIT n` hands the whole batch to whichever site
 * has the most rows waiting, pass after pass, while the other sites' approvals
 * stay open past their deadline.
 */
async function approvalsBySiteTurn(db: Database, where: SQL | undefined, limit: number | undefined) {
  const turn = sql<number>`row_number() over (partition by ${agentApprovals.siteId} order by ${agentApprovals.expiresAt})`.as('turn');
  const ranked = db
    .select({
      id: agentApprovals.id,
      siteId: agentApprovals.siteId,
      agent: agentApprovals.requestedByAgent,
      expiresAt: agentApprovals.expiresAt,
      turn,
    })
    .from(agentApprovals)
    .where(where)
    .as('ranked');
  return db
    .select({ id: ranked.id, siteId: ranked.siteId, agent: ranked.agent, expiresAt: ranked.expiresAt })
    .from(ranked)
    .orderBy(asc(ranked.turn), asc(ranked.expiresAt))
    .limit(Math.max(1, Math.trunc(limit ?? SWEEP_BATCH_SIZE)));
}

/**
 * Tells people about approvals in the last 24 hours before their deadline, or
 * in the last half of a shorter one. The `approval.expiring` row is the record
 * that a deadline was announced; it names the deadline as well as the approval,
 * so an approval that was reopened with a new one is announced again.
 */
async function announceExpiringApprovals(
  deps: Pick<Parameters<typeof sweepExpiredApprovals>[0], 'db' | 'notify' | 'limit' | 'scope'>,
  now: Date,
): Promise<void> {
  try {
    // These columns are `timestamp` holding UTC. Everything stays in that type: a
    // `timestamptz` here would be read in the session's time zone.
    const deadlineText = sql`to_char(${agentApprovals.expiresAt}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
    const expiring = await approvalsBySiteTurn(
      deps.db,
      and(
        eq(agentApprovals.kind, 'approval'),
        eq(agentApprovals.status, 'pending'),
        gt(agentApprovals.expiresAt, now),
        lte(agentApprovals.expiresAt, new Date(now.getTime() + 24 * HOUR_MS)),
        sql`${agentApprovals.expiresAt} - ${now.toISOString()}::timestamp <= (${agentApprovals.expiresAt} - ${agentApprovals.createdAt}) / 2`,
        // A notice for this deadline is at most 24 hours old, which bounds the lookup.
        notExists(
          deps.db
            .select({ id: activity.id })
            .from(activity)
            .where(
              and(
                eq(activity.siteId, agentApprovals.siteId),
                gt(activity.createdAt, new Date(now.getTime() - 25 * HOUR_MS)),
                eq(activity.action, 'approval.expiring'),
                sql`${activity.payload} ->> 'approvalId' = ${agentApprovals.id}`,
                sql`${activity.payload} ->> 'expiresAt' = ${deadlineText}`,
              ),
            ),
        ),
        siteScopeWhere(agentApprovals.siteId, deps.scope),
      ),
      deps.limit,
    );
    if (expiring.length === 0) return;

    await deps.db.insert(activity).values(
      expiring.map((row) => ({
        siteId: row.siteId,
        action: 'approval.expiring',
        payload: { approvalId: row.id, expiresAt: row.expiresAt!.toISOString() },
        createdAt: now,
      })),
    );
    await Promise.allSettled(
      expiring.map(async (row) =>
        deps.notify?.(row.siteId, {
          kind: 'approval',
          severity: 'warning',
          title: 'Approval expires soon',
          body: `A request from ${row.agent} expires at ${row.expiresAt!.toISOString()} if nobody decides it.`,
          deepLink: `/mission-control/inbox?entry=approval:${row.id}`,
          entityId: row.id,
        }),
      ),
    );
  } catch (error) {
    console.error('[approval-expiry-sweep] notice failed', error instanceof Error ? error.message : String(error));
  }
}

/** Expires one approval, or returns null when a decision or another sweep got there first. */
async function expireApproval(db: Database, siteId: string, approvalId: string, now: Date): Promise<ExpiredApproval | null> {
  const result = await db.transaction(async (tx) => {
    const [approval] = await tx
      .update(agentApprovals)
      .set({ status: 'expired', decidedAt: now, decisionReason: 'Not decided before the deadline.' })
      .where(
        and(
          eq(agentApprovals.id, approvalId),
          eq(agentApprovals.siteId, siteId),
          eq(agentApprovals.kind, 'approval'),
          eq(agentApprovals.status, 'pending'),
          lte(agentApprovals.expiresAt, now),
        ),
      )
      .returning();
    if (!approval) return null;

    if (approval.legacyApprovalId) {
      await tx
        .update(aiApprovals)
        .set({ status: 'expired', decidedAt: now })
        .where(
          and(eq(aiApprovals.id, approval.legacyApprovalId), eq(aiApprovals.siteId, siteId), eq(aiApprovals.status, 'pending')),
        );
    }
    const [call] = await tx
      .update(agentToolCalls)
      .set({ status: 'denied', error: 'Approval expired before a decision.', finishedAt: now })
      .where(
        and(
          eq(agentToolCalls.id, approval.subjectId),
          eq(agentToolCalls.siteId, siteId),
          eq(agentToolCalls.status, 'pending_approval'),
        ),
      )
      .returning({ toolName: agentToolCalls.toolName });

    // The run is locked before its other approvals are counted. Two sweeps
    // expiring the last two approvals of one run at the same time would
    // otherwise each see the other's as still pending, and neither would close
    // the run.
    const [run] = await tx
      .select({ status: agentRuns.status, agentName: agentRuns.agentName })
      .from(agentRuns)
      .where(and(eq(agentRuns.id, approval.runId), eq(agentRuns.siteId, siteId)))
      .for('update');
    const [open] = await tx
      .select({ id: agentApprovals.id })
      .from(agentApprovals)
      .where(
        and(
          eq(agentApprovals.runId, approval.runId),
          eq(agentApprovals.siteId, siteId),
          eq(agentApprovals.kind, 'approval'),
          inArray(agentApprovals.status, ['pending', 'deciding']),
        ),
      )
      .limit(1);
    const runFailed = !open && run?.status === 'awaiting_approval';
    if (runFailed) {
      await tx
        .update(agentRuns)
        .set({
          status: 'failed',
          error: 'An approval was not decided before its deadline.',
          finishedAt: now,
          updatedAt: now,
          metrics: sql`coalesce(${agentRuns.metrics}, '{}'::jsonb) || ${JSON.stringify({
            stopReason: APPROVAL_EXPIRED_STOP_REASON,
            approvalId,
          })}::jsonb`,
        })
        .where(and(eq(agentRuns.id, approval.runId), eq(agentRuns.siteId, siteId)));
    }

    await tx.insert(activity).values({
      siteId,
      action: 'approval.expired',
      payload: {
        approvalId,
        legacyApprovalId: approval.legacyApprovalId,
        runId: approval.runId,
        toolName: call?.toolName ?? null,
        expiresAt: approval.expiresAt?.toISOString() ?? null,
        runFailed,
      },
    });
    return { approval, runFailed, agentName: run?.agentName ?? '' };
  });
  if (!result) return null;
  observeApprovalDecision(result.approval);
  if (result.runFailed) {
    agentRunsTotal.inc({ agent: metricAgent(result.agentName), status: 'failed', stop_reason: APPROVAL_EXPIRED_STOP_REASON });
  }
  return { approvalId, siteId, runId: result.approval.runId, runFailed: result.runFailed };
}

/**
 * Closes the undecided approvals of a run that was cancelled. Such an approval
 * can no longer resume anything: deciding it is refused. Left `pending` it
 * stays in the inbox, counts against the site's limit and waits for the expiry
 * sweep, for up to the whole approval lifetime.
 *
 * Only `pending` rows: a claimed (`deciding`) one belongs to the decision that
 * holds it, which sees the cancellation itself.
 */
export async function closeOpenApprovalsForRun(db: Database, siteId: string, runId: string, reason: string): Promise<number> {
  const now = new Date();
  // One unit: an approval closed without its tool call would leave that call
  // `pending_approval` with nothing left that could ever decide it.
  const closed = await db.transaction(async (tx) => {
  const rows = await tx
    .update(agentApprovals)
    .set({ status: 'cancelled', decidedAt: now, decisionReason: `run cancelled: ${reason}`.slice(0, 1000) })
    .where(
      and(
        eq(agentApprovals.siteId, siteId),
        eq(agentApprovals.runId, runId),
        eq(agentApprovals.kind, 'approval'),
        eq(agentApprovals.status, 'pending'),
      ),
    )
    .returning();
  for (const approval of rows) {
    if (approval.legacyApprovalId) {
      await tx
        .update(aiApprovals)
        .set({ status: 'cancelled', decidedAt: now })
        .where(and(eq(aiApprovals.id, approval.legacyApprovalId), eq(aiApprovals.siteId, siteId), eq(aiApprovals.status, 'pending')));
    }
    await tx
      .update(agentToolCalls)
      .set({ status: 'denied', error: `Run was cancelled (${reason}) before the approval was decided.`, finishedAt: now })
      .where(
        and(eq(agentToolCalls.id, approval.subjectId), eq(agentToolCalls.siteId, siteId), eq(agentToolCalls.status, 'pending_approval')),
      );
    await tx.insert(activity).values({
      siteId,
      action: 'approval.cancelled',
      payload: { approvalId: approval.id, legacyApprovalId: approval.legacyApprovalId, runId, reason },
    });
  }
  return rows;
  });
  for (const approval of closed) observeApprovalDecision(approval);
  return closed.length;
}

/**
 * Most approvals one agent may have waiting for a decision on one site. The
 * next run that has to ask is deferred with `APPROVAL_BACKLOG_FULL`. Every
 * waiting approval is a row the inbox lists and every sweep reads, and an agent
 * can park them much faster than people decide them. Per agent, so that one
 * agent's backlog does not stop the others.
 */
export const MAX_PENDING_APPROVALS_PER_AGENT = 500;

/**
 * Most approvals with a deadline one site may have waiting, over all its
 * agents. The limit per agent alone bounds nothing for a caller who may name
 * the agent of a goal freely: every new name would be a new backlog.
 */
export const MAX_PENDING_APPROVALS_PER_SITE = 5_000;

/** In the message of a deferral for a full backlog; the queue worker reads it. */
export const APPROVAL_BACKLOG_MARKER = 'approval_backlog_full';

/**
 * Whether `agentName` may park one more approval on `siteId`. Only approvals
 * with a deadline count: one without (parked before v2.7.0, or on a site whose
 * policy sets none) never leaves by itself, so counting it would stop the agent
 * until people have worked through the backlog by hand.
 */
export async function approvalBacklogHasRoom(
  db: Database,
  siteId: string,
  agentName: string,
  max = MAX_PENDING_APPROVALS_PER_AGENT,
): Promise<boolean> {
  const waiting = await db
    .select({ id: agentApprovals.id })
    .from(agentApprovals)
    .where(
      and(
        eq(agentApprovals.siteId, siteId),
        eq(agentApprovals.requestedByAgent, agentName),
        eq(agentApprovals.kind, 'approval'),
        inArray(agentApprovals.status, ['pending', 'deciding']),
        isNotNull(agentApprovals.expiresAt),
      ),
    )
    .limit(max);
  return waiting.length < max;
}

/** Whether the site as a whole may park one more approval. Counts as {@link approvalBacklogHasRoom} does. */
export async function siteApprovalBacklogHasRoom(db: Database, siteId: string, max = MAX_PENDING_APPROVALS_PER_SITE): Promise<boolean> {
  const waiting = await db
    .select({ id: agentApprovals.id })
    .from(agentApprovals)
    .where(
      and(
        eq(agentApprovals.siteId, siteId),
        eq(agentApprovals.kind, 'approval'),
        inArray(agentApprovals.status, ['pending', 'deciding']),
        isNotNull(agentApprovals.expiresAt),
      ),
    )
    .limit(max);
  return waiting.length < max;
}
