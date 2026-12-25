/**
 * Earned-autonomy baseline for the `git-sync` agent role.
 *
 * Seeds conservative L1 (PROPOSE) grants for git-sync's write capabilities so
 * any autonomous action it later performs starts fully human-gated — matching
 * the Content-OS baseline (every (role, capability) starts at L1; operators
 * promote based on evidence). Idempotent via AutonomyService.setGrant (upsert).
 */
import type { Database } from '@lumibase/database';
import {
  AUTONOMY_LEVELS,
  AutonomyService,
} from '../../services/autonomy-service';

export const GIT_SYNC_ROLE = 'git-sync';

/**
 * Opening or updating a pull request on a `lumibase/*` branch (#349, #351).
 * Never a push to the default branch: at L1 (PROPOSE) the PR is the proposal
 * and a human merges it.
 */
export const GIT_PR_CAPABILITY = 'git:pr';

/** Capabilities git-sync may exercise that warrant an explicit autonomy grant. */
export const GIT_SYNC_GRANT_CAPABILITIES = ['items:write', GIT_PR_CAPABILITY] as const;

/**
 * Whether git-sync may open a PR on its own for this site: the grant for
 * `git:pr` must be at least L1 (PROPOSE). L0 (SHADOW) or a missing grant means
 * no autonomous PR; a human-triggered export is unaffected.
 */
export async function gitSyncMayOpenPullRequest(db: Database, siteId: string): Promise<boolean> {
  const level = await new AutonomyService({ db, siteId }).getGrantLevel(GIT_SYNC_ROLE, GIT_PR_CAPABILITY);
  return level !== null && level >= AUTONOMY_LEVELS.PROPOSE;
}

export async function ensureGitSyncAutonomyBaseline(
  db: Database,
  siteId: string,
): Promise<void> {
  const autonomy = new AutonomyService({ db, siteId });
  for (const capability of GIT_SYNC_GRANT_CAPABILITIES) {
    const existing = await autonomy.getGrantLevel(GIT_SYNC_ROLE, capability);
    if (existing !== null) continue; // don't override operator-set levels
    await autonomy.setGrant(GIT_SYNC_ROLE, capability, AUTONOMY_LEVELS.PROPOSE, {
      evidence: { source: 'git_integration_bootstrap' },
    });
  }
}
