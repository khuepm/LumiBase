import { agentApprovals, type Database } from '@lumibase/database';
import { and, asc, eq, lte } from 'drizzle-orm';
import type { CacheProvider, QueueProvider, SearchProvider } from '@lumibase/runtime';
import { itemServiceForSystem } from './item-service-factory';
import { queueAccepts } from './queue-routing';
import { jobDbFor } from '../platform/database';
import { siteScopeWhere, type SiteScope } from '../platform/site-scope';
import { VETO_COMMIT_MAX_ATTEMPTS, VetoService } from './veto-service';

/**
 * Veto-window commit runner (Content OS task 14.2 / Req 13.3, 13.5).
 *
 * Primary path: staging enqueues a delayed job on `agent-veto-commits`
 * that fires at `autoCommitAt`. Safety net: a periodic sweep commits any
 * due staging the queue missed (lost jobs, runtimes without a queue
 * adapter). Both paths converge on `VetoService.commit`, which re-checks
 * the approval status and deadline before touching anything — a veto or
 * an early job can never cause a premature or double commit.
 */

export const VETO_COMMITS_QUEUE = 'agent-veto-commits';

export interface VetoCommitJobPayload {
  siteId: string;
  approvalId: string;
  /** 1-based delivery attempt; drives backoff and the failure incident. */
  attempt?: number;
}

export interface VetoCommitWorkerDeps {
  db: Database;
  cache?: CacheProvider;
  search?: SearchProvider;
  queue?: QueueProvider;
  /** Sites a sweep pass may touch (#1110); `undefined` = every site, as before. */
  scope?: SiteScope;
}

function backoffMs(attempt: number): number {
  return Math.min(30_000 * 2 ** (attempt - 1), 30 * 60_000);
}

export async function processVetoCommitJob(
  deps: VetoCommitWorkerDeps,
  payload: VetoCommitJobPayload,
): Promise<void> {
  // Before any statement: the site's own database, or a rejection the queue
  // retries (#1110). Never the default database by fallback.
  const db = await jobDbFor(deps.db, payload.siteId);
  return commitOnDb(db === deps.db ? deps : { ...deps, db }, payload);
}

/** One veto commit on `deps.db`, already the site's database. */
async function commitOnDb(deps: VetoCommitWorkerDeps, payload: VetoCommitJobPayload): Promise<void> {
  const attempt = payload.attempt ?? 1;
  const veto = new VetoService({ db: deps.db, siteId: payload.siteId });
  // System context: the veto window already captured the human authorization
  // decision; committing an approved change runs with system privileges.
  const itemService = itemServiceForSystem(
    {
      db: deps.db,
      siteId: payload.siteId,
      cache: deps.cache,
      search: deps.search,
      queue: deps.queue,
    },
    'background-worker',
  );

  // Retries go on the queue only where it is bound. Workers has no
  // `agent-veto-commits` binding (B131): there the next sweep is the retry, and
  // an enqueue that threw would abort the sweep's remaining approvals.
  try {
    const result = await veto.commit(payload.approvalId, itemService);
    if (result.outcome === 'waiting' && queueAccepts(deps.queue, VETO_COMMITS_QUEUE)) {
      // Fired early (clock skew / re-delivery): try again at the deadline.
      await deps.queue.enqueue<VetoCommitJobPayload>(
        VETO_COMMITS_QUEUE,
        'commit',
        { ...payload, attempt },
        { delay: 60_000 },
      );
    }
  } catch (err) {
    // Staging stays intact on failure (Req 13.5); retry with backoff and
    // open an incident once the attempts are exhausted.
    const message = err instanceof Error ? err.message : String(err);
    await veto.recordCommitFailure(payload.approvalId, attempt, message);
    if (attempt < VETO_COMMIT_MAX_ATTEMPTS && queueAccepts(deps.queue, VETO_COMMITS_QUEUE)) {
      await deps.queue.enqueue<VetoCommitJobPayload>(
        VETO_COMMITS_QUEUE,
        'commit',
        { ...payload, attempt: attempt + 1 },
        { delay: backoffMs(attempt) },
      );
    }
  }
}

/** Long-lived runtime consumer (Docker/Node). */
export function registerVetoCommitWorker(deps: VetoCommitWorkerDeps): void {
  deps.queue?.process<VetoCommitJobPayload>(VETO_COMMITS_QUEUE, async (job) => {
    await processVetoCommitJob(deps, job.data);
  });
}

/**
 * Safety-net sweep: commits every due staging across sites. System-level
 * job (like audit rotation) — it iterates due approvals and processes each
 * within its own site scope.
 */
export async function sweepDueVetoCommits(deps: VetoCommitWorkerDeps, now = new Date()): Promise<number> {
  const due = await deps.db
    .select({ id: agentApprovals.id, siteId: agentApprovals.siteId })
    .from(agentApprovals)
    .where(
      and(
        eq(agentApprovals.kind, 'veto'),
        eq(agentApprovals.status, 'pending'),
        lte(agentApprovals.autoCommitAt, now),
        siteScopeWhere(agentApprovals.siteId, deps.scope),
      ),
    )
    .orderBy(asc(agentApprovals.autoCommitAt))
    .limit(100);

  // `deps.db` is already the database of this pass and `scope` keeps the rows
  // to its sites, so each commit runs here without a second resolver lookup.
  for (const approval of due) {
    await commitOnDb(deps, { siteId: approval.siteId, approvalId: approval.id });
  }
  return due.length;
}
