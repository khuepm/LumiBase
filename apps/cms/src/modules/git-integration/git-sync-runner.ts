/**
 * Gates around the git-sync fix loop (#351). A verified CI-failure webhook
 * calls {@link runGitSyncFix}; it decides whether the agent may run at all,
 * fetches the stored log and hands over to {@link proposeCiFix}.
 *
 * In order, a run is skipped when:
 *   - the integration has not opted in (`sync_config.ciFix !== true`);
 *   - the failing branch is one of the agent's own `lumibase/fix-ci-*` branches;
 *   - this run id was already handled (webhook redelivery);
 *   - agents are frozen on the site (kill switch: site or `git-sync` role);
 *   - the `git-sync` grant for `git:pr` is below L1;
 *   - the same job already failed {@link MAX_FIX_ATTEMPTS} times without a
 *     green run in between — the first time this records an `agent_incident`
 *     and stops retrying until the job passes again;
 *   - the per-site write-rate budget of the load guard is spent;
 *   - no generation model is configured for the site.
 * Every attempted run is audited with actor `system`.
 */
import type { Database } from '@lumibase/database';
import { gitIntegrations } from '@lumibase/database';
import type { CacheProvider, StorageProvider } from '@lumibase/runtime';
import { AutonomyService } from '../../services/autonomy-service';
import { KillSwitchService } from '../../services/kill-switch-service';
import { getLoadGuard, type LoadGuardService } from '../../services/load-guard-service';
import { AuditLogger } from '../audit/logger';
import { GIT_PR_CAPABILITY, GIT_SYNC_ROLE, gitSyncMayOpenPullRequest } from './autonomy';
import { getOrFetchLog } from './ci-log-store';
import {
  GIT_FIX_BRANCH_PREFIX,
  proposeCiFix,
  type CiFailure,
  type FixBudget,
  type FixModel,
  type FixOutcome,
} from './git-sync-agent';
import { parseRepoFullName, type GitProvider } from './providers/types';

export const MAX_FIX_ATTEMPTS = 3;
/** Agent writes (fix PRs) per site per minute. */
export const FIX_WRITES_PER_MINUTE = 2;
const SEEN_TTL_SECONDS = 7 * 24 * 60 * 60;
const ATTEMPTS_TTL_SECONDS = 30 * 24 * 60 * 60;

export type SkipReason =
  | 'disabled'
  | 'own_branch'
  | 'duplicate'
  | 'frozen'
  | 'autonomy'
  | 'incident_open'
  | 'rate_limited'
  | 'no_model';

export type GitSyncRunOutcome =
  | { status: 'skipped'; reason: SkipReason }
  | { status: 'incident'; attempts: number; incidentId: string }
  | FixOutcome
  | { status: 'error'; message: string };

export interface GitSyncFixDeps {
  db: Database;
  cache: CacheProvider;
  storage: StorageProvider;
  siteId: string;
  row: typeof gitIntegrations.$inferSelect;
  resolveProvider: (row: typeof gitIntegrations.$inferSelect) => Promise<GitProvider>;
  /** Null when the site has no generation model configured. */
  resolveModel: () => Promise<FixModel | null>;
  requestId?: string | null;
  budget?: Partial<FixBudget>;
  loadGuard?: LoadGuardService;
  /** Defaults to {@link FIX_WRITES_PER_MINUTE}. */
  writesPerMinute?: number;
}

const keys = (siteId: string, integrationId: string) => ({
  seen: (runId: string) => `git-sync:fix:seen:${siteId}:${integrationId}:${runId}`,
  attempts: (jobKey: string) => `git-sync:fix:attempts:${siteId}:${integrationId}:${jobKey}`,
  incident: (jobKey: string) => `git-sync:fix:incident:${siteId}:${integrationId}:${jobKey}`,
});

export function ciFixEnabled(row: typeof gitIntegrations.$inferSelect): boolean {
  return (row.syncConfig as Record<string, unknown> | null)?.['ciFix'] === true;
}

/** A green run of the job clears its failure count and any open incident marker. */
export async function resetFixAttempts(
  cache: CacheProvider,
  siteId: string,
  integrationId: string,
  jobKey: string,
): Promise<void> {
  const k = keys(siteId, integrationId);
  await cache.delete(k.attempts(jobKey));
  await cache.delete(k.incident(jobKey));
}

export async function runGitSyncFix(deps: GitSyncFixDeps, failure: CiFailure): Promise<GitSyncRunOutcome> {
  const { db, cache, siteId, row } = deps;
  const integrationId = row.id;
  const k = keys(siteId, integrationId);
  const audit = async (event: string, metadata: Record<string, unknown>): Promise<void> => {
    try {
      await new AuditLogger({ db, siteId }).write({
        event,
        requestId: deps.requestId ?? null,
        metadata: {
          integrationId,
          actor: 'system',
          agentRole: GIT_SYNC_ROLE,
          providerRunId: failure.providerRunId,
          commitSha: failure.headSha,
          ...metadata,
        },
      });
    } catch {
      // audit is best-effort
    }
  };
  const skip = async (reason: SkipReason, logIt = true): Promise<GitSyncRunOutcome> => {
    if (logIt) await audit('git_sync_fix_skipped', { reason });
    return { status: 'skipped', reason };
  };

  if (!ciFixEnabled(row)) return skip('disabled', false);
  if (failure.headBranch.startsWith(GIT_FIX_BRANCH_PREFIX)) return skip('own_branch', false);
  if (await cache.get(k.seen(failure.providerRunId))) return skip('duplicate', false);
  await cache.set(k.seen(failure.providerRunId), '1', { ttl: SEEN_TTL_SECONDS });

  const frozen = await new KillSwitchService({ db, siteId }).frozenScopeFor(GIT_SYNC_ROLE);
  if (frozen) return skip('frozen');
  if (!(await gitSyncMayOpenPullRequest(db, siteId))) return skip('autonomy');

  if (await cache.get(k.incident(failure.jobKey))) return skip('incident_open');
  const attempts = Number((await cache.get<string>(k.attempts(failure.jobKey))) ?? '0');
  if (attempts >= MAX_FIX_ATTEMPTS) {
    // No capability on the incident: a red build is not proof the agent
    // misbehaved, so this stops the retries without demoting the grant.
    const { incidentId } = await new AutonomyService({ db, siteId }).recordIncident({
      agentRole: GIT_SYNC_ROLE,
      source: 'runtime_error',
      severity: 'medium',
      detail: {
        source: 'ci_fix_attempts_exhausted',
        integrationId,
        jobKey: failure.jobKey,
        attempts,
        providerRunId: failure.providerRunId,
      },
    });
    await cache.set(k.incident(failure.jobKey), incidentId, { ttl: ATTEMPTS_TTL_SECONDS });
    await audit('git_sync_fix_incident', { jobKey: failure.jobKey, attempts, incidentId });
    return { status: 'incident', attempts, incidentId };
  }

  const guard = deps.loadGuard ?? getLoadGuard();
  if (!guard.tryConsumeWrite(`git-sync:${siteId}`, deps.writesPerMinute ?? FIX_WRITES_PER_MINUTE).allowed) return skip('rate_limited');

  const model = await deps.resolveModel();
  if (!model) return skip('no_model');

  await cache.set(k.attempts(failure.jobKey), String(attempts + 1), { ttl: ATTEMPTS_TTL_SECONDS });
  try {
    const provider = await deps.resolveProvider(row);
    const repo = parseRepoFullName(row.repoFullName);
    const log = await getOrFetchLog({ db, storage: deps.storage, siteId, integrationId }, provider, repo, failure.providerRunId);
    const outcome = await proposeCiFix({ provider, repo, failure, log, model, budget: deps.budget });
    const { status, toolCalls, costUsd } = outcome;
    if (outcome.status === 'proposed') {
      await audit('git_sync_fix_proposed', {
        capability: GIT_PR_CAPABILITY,
        branch: outcome.branch,
        prNumber: outcome.prNumber,
        files: outcome.files,
        toolCalls,
        costUsd,
        attempt: attempts + 1,
      });
    } else {
      await audit('git_sync_fix_not_proposed', {
        outcome: status,
        detail: 'reason' in outcome ? outcome.reason : outcome.status === 'budget_exhausted' ? outcome.limit : null,
        toolCalls,
        costUsd,
        attempt: attempts + 1,
      });
    }
    return outcome;
  } catch (err) {
    const message = err instanceof Error ? err.message.slice(0, 300) : 'unknown error';
    await audit('git_sync_fix_failed', { error: message, attempt: attempts + 1 });
    return { status: 'error', message };
  }
}
