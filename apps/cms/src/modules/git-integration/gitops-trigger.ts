/**
 * Auto-reconcile on merge to the tracked branch (#350).
 *
 * The webhook handler verifies the signature and the repository *before* this
 * module sees the payload. From a verified `push` (GitHub, GitLab "Push Hook")
 * or a merged PR/MR targeting the tracked branch it derives the head commit,
 * then:
 *
 *   - coalesces per (site, integration): while a reconcile runs, newer commits
 *     only replace the pending sha, so a burst of merges becomes one more run
 *     for the newest commit (covering the whole range); a sha already
 *     reconciled is never reconciled again (push + PR-merged for the same
 *     commit trigger once);
 *   - skips a site whose agents are frozen (kill switch, site scope or the
 *     `git-sync` role) and posts a `pending` status saying so;
 *   - runs the same sync as `POST /gitops/sync` at that sha: intents are
 *     upserted and reconciled (the reconciler keeps honouring each intent's
 *     maintenance window), the schema half becomes a pending approval
 *     requested by the `git-sync` agent role — never applied;
 *   - posts the result to the commit as `lumibase/gitops-reconcile` and
 *     audits it with actor `system` and the sha.
 *
 * Opt-out per integration with `sync_config.autoSync: false`. The tracked
 * branch is `sync_config.branch`, else the repository's default branch from
 * the payload.
 */
import type { Database } from '@lumibase/database';
import { gitIntegrations } from '@lumibase/database';
import type { CacheProvider } from '@lumibase/runtime';
import { and, eq } from 'drizzle-orm';
import { resolveApprovalRequester } from '../../services/approval-requester';
import { KillSwitchService } from '../../services/kill-switch-service';
import { AuditLogger } from '../audit/logger';
import { GIT_SYNC_ROLE } from './autonomy';
import { syncFromRepo, type GitOpsSyncResult } from './gitops';
import {
  GitOpsApprovalStore,
  GitOpsSchemaService,
  gitopsSchemaImporter,
  planSchemaFromRepo,
  type ProposeOutcome,
  type SchemaImporter,
} from './gitops-schema';
import { recordProvenance } from './provenance';
import { parseRepoFullName, type GitProvider, type RepoRef } from './providers/types';
import type { WebhookProvider } from './webhook/verify';

export const RECONCILE_STATUS_CONTEXT = 'lumibase/gitops-reconcile';
const ZERO_SHA = /^0+$/;
const RUN_LOCK_TTL_SECONDS = 300;
const DONE_TTL_SECONDS = 7 * 24 * 60 * 60;

export interface MergeTrigger {
  branch: string;
  sha: string;
  kind: 'push' | 'merged';
}

const obj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);

/**
 * The tracked-branch head a verified event points at, or null when the event
 * is not a merge/push to the tracked branch. Pure.
 */
export function detectMergeTrigger(
  provider: WebhookProvider,
  event: string,
  payload: Record<string, unknown>,
  configuredBranch?: string | null,
): MergeTrigger | null {
  if (provider === 'github') {
    const tracked = configuredBranch ?? str(obj(payload['repository'])['default_branch']);
    if (!tracked) return null;
    if (event === 'push') {
      const ref = str(payload['ref']);
      const sha = str(payload['after']);
      if (ref !== `refs/heads/${tracked}` || !sha || ZERO_SHA.test(sha)) return null;
      return { branch: tracked, sha, kind: 'push' };
    }
    if (event === 'pull_request') {
      const pr = obj(payload['pull_request']);
      if (payload['action'] !== 'closed' || pr['merged'] !== true) return null;
      if (str(obj(pr['base'])['ref']) !== tracked) return null;
      const sha = str(pr['merge_commit_sha']);
      return sha ? { branch: tracked, sha, kind: 'merged' } : null;
    }
    return null;
  }

  // GitLab
  const project = obj(payload['project']);
  const tracked = configuredBranch ?? str(project['default_branch']);
  if (!tracked) return null;
  const e = event.toLowerCase();
  if (e.includes('push')) {
    const ref = str(payload['ref']);
    const sha = str(payload['after']) ?? str(payload['checkout_sha']);
    if (ref !== `refs/heads/${tracked}` || !sha || ZERO_SHA.test(sha)) return null;
    return { branch: tracked, sha, kind: 'push' };
  }
  if (e.includes('merge request')) {
    const attrs = obj(payload['object_attributes']);
    if (attrs['action'] !== 'merge' && attrs['state'] !== 'merged') return null;
    if (str(attrs['target_branch']) !== tracked) return null;
    const sha = str(attrs['merge_commit_sha']) ?? str(attrs['squash_commit_sha']);
    return sha ? { branch: tracked, sha, kind: 'merged' } : null;
  }
  return null;
}

// ── Coalescing ────────────────────────────────────────────────────────────

export type ScheduleOutcome = 'ran' | 'coalesced' | 'duplicate';

const keys = (siteId: string, integrationId: string) => ({
  pending: `gitops:reconcile:pending:${siteId}:${integrationId}`,
  running: `gitops:reconcile:running:${siteId}:${integrationId}`,
  done: (sha: string) => `gitops:reconcile:done:${siteId}:${integrationId}:${sha}`,
});

/**
 * Run `reconcile` for `sha`, coalescing concurrent triggers of the same
 * integration. Best effort across processes (the cache has no CAS); the
 * per-sha `done` marker is what keeps a commit from being reconciled twice.
 */
export async function scheduleReconcile(
  cache: CacheProvider,
  siteId: string,
  integrationId: string,
  sha: string,
  reconcile: (sha: string) => Promise<void>,
): Promise<ScheduleOutcome> {
  const k = keys(siteId, integrationId);
  if (await cache.get(k.done(sha))) return 'duplicate';
  await cache.set(k.pending, sha, { ttl: DONE_TTL_SECONDS });
  if (await cache.get(k.running)) return 'coalesced';
  await cache.set(k.running, '1', { ttl: RUN_LOCK_TTL_SECONDS });
  try {
    for (;;) {
      const next = await cache.get<string>(k.pending);
      if (!next) break;
      await cache.delete(k.pending);
      if (await cache.get(k.done(next))) continue;
      try {
        await reconcile(next);
      } finally {
        await cache.set(k.done(next), '1', { ttl: DONE_TTL_SECONDS });
      }
    }
  } finally {
    await cache.delete(k.running);
  }
  return 'ran';
}

// ── One reconcile ─────────────────────────────────────────────────────────

export interface ReconcileDeps {
  db: Database;
  siteId: string;
  integrationId: string;
  provider: GitProvider;
  repo: RepoRef;
  importer: SchemaImporter;
  schemaService: GitOpsSchemaService;
  audit: (event: string, metadata: Record<string, unknown>) => Promise<void>;
}

export interface ReconcileOutcome {
  sha: string;
  frozen: boolean;
  intents: GitOpsSyncResult | null;
  schema: ProposeOutcome | null;
  state: 'pending' | 'success' | 'failure';
  description: string;
}

function describe(intents: GitOpsSyncResult, schema: ProposeOutcome): { state: 'success' | 'failure'; description: string } {
  const changed = intents.applied.filter((a) => a.action !== 'unchanged').length;
  const parts: string[] = [];
  if (intents.found) parts.push(`${changed} intent(s) changed`);
  if (schema.status === 'pending_approval') parts.push('schema change awaiting approval');
  else if (schema.status === 'clean') parts.push('schema in sync');
  else if (schema.status === 'invalid') parts.push('schema file invalid');
  if (intents.goalsCreated > 0) parts.push(`${intents.goalsCreated} goal(s) created`);
  const failed = intents.errors.length > 0 || schema.status === 'invalid';
  if (failed) parts.push(`${intents.errors.length + (schema.status === 'invalid' ? schema.errors.length : 0)} error(s)`);
  return {
    state: failed ? 'failure' : 'success',
    description: (parts.join('; ') || 'No LumiBase config in this commit').slice(0, 140),
  };
}

export async function reconcileCommit(deps: ReconcileDeps, sha: string): Promise<ReconcileOutcome> {
  const { db, siteId, integrationId, provider, repo } = deps;

  const frozen = await new KillSwitchService({ db, siteId }).frozenScopeFor(GIT_SYNC_ROLE);
  if (frozen) {
    const outcome: ReconcileOutcome = {
      sha,
      frozen: true,
      intents: null,
      schema: null,
      state: 'pending',
      description: `Not reconciled: agents are frozen on this site (${frozen} scope).`,
    };
    await postStatus(provider, repo, sha, outcome);
    await deps.audit('git_gitops_auto_sync_skipped', { commitSha: sha, actor: 'system', reason: 'frozen', scope: frozen });
    return outcome;
  }

  const intents = await syncFromRepo(provider, repo, { db, siteId, integrationId, userId: null }, sha);
  const plan = await planSchemaFromRepo(provider, repo, deps.importer, sha);
  const schema = await deps.schemaService.propose(plan, {
    integrationId,
    commitSha: sha,
    requestedBy: { kind: 'agentRole', role: GIT_SYNC_ROLE },
  });
  const { state, description } = describe(intents, schema);
  const outcome: ReconcileOutcome = { sha, frozen: false, intents, schema, state, description };

  await db
    .update(gitIntegrations)
    .set({ lastSyncAt: new Date() })
    .where(and(eq(gitIntegrations.siteId, siteId), eq(gitIntegrations.id, integrationId)));
  await postStatus(provider, repo, sha, outcome);
  await deps.audit('git_gitops_auto_synced', {
    commitSha: sha,
    actor: 'system',
    agentRole: GIT_SYNC_ROLE,
    state,
    intentsChanged: intents.applied.filter((a) => a.action !== 'unchanged').length,
    errors: intents.errors.length,
    schema: schema.status,
    goalsCreated: intents.goalsCreated,
  });
  return outcome;
}

async function postStatus(provider: GitProvider, repo: RepoRef, sha: string, outcome: ReconcileOutcome): Promise<void> {
  try {
    await provider.postCommitStatus(repo, sha, {
      state: outcome.state,
      context: RECONCILE_STATUS_CONTEXT,
      description: outcome.description,
    });
  } catch {
    // Missing write scope must not fail the reconcile itself.
  }
}

// ── Webhook entrypoint ────────────────────────────────────────────────────

export interface MergeTriggerArgs {
  db: Database;
  cache: CacheProvider;
  siteId: string;
  row: typeof gitIntegrations.$inferSelect;
  provider: WebhookProvider;
  event: string;
  /** Verified payload (signature + repository already checked by the caller). */
  payload: Record<string, unknown>;
  resolveProvider: (row: typeof gitIntegrations.$inferSelect) => Promise<GitProvider>;
  requestId?: string | null;
  /** Injected in tests; defaults to the DB-backed importer. */
  importer?: SchemaImporter;
}

/**
 * The trigger a verified webhook carries for this integration, honouring the
 * `sync_config.autoSync` opt-out and `sync_config.branch`. Pure.
 */
export function mergeTriggerFor(
  row: typeof gitIntegrations.$inferSelect,
  provider: WebhookProvider,
  event: string,
  payload: Record<string, unknown>,
): MergeTrigger | null {
  const cfg = (row.syncConfig as Record<string, unknown> | null) ?? {};
  if (cfg['autoSync'] === false) return null;
  const branch = typeof cfg['branch'] === 'string' && cfg['branch'] ? cfg['branch'] : null;
  return detectMergeTrigger(provider, event, payload, branch);
}

/** Runs the auto-reconcile for a verified webhook; null when not a trigger. */
export async function runMergeTrigger(args: MergeTriggerArgs): Promise<ScheduleOutcome | null> {
  const trigger = mergeTriggerFor(args.row, args.provider, args.event, args.payload);
  if (!trigger) return null;
  const { db, cache, siteId, row } = args;
  const integrationId = row.id;
  const audit = async (event: string, metadata: Record<string, unknown>): Promise<void> => {
    try {
      await new AuditLogger({ db, siteId }).write({
        event,
        requestId: args.requestId ?? null,
        metadata: { integrationId, ...metadata },
      });
    } catch {
      // audit is best-effort
    }
  };
  const importer = args.importer ?? gitopsSchemaImporter(db, siteId, cache);
  const schemaService = new GitOpsSchemaService({
    store: new GitOpsApprovalStore({ db, siteId }),
    importer,
    recordProvenance: (p) => recordProvenance(db, { siteId, integrationId, changeType: 'schema', ...p }),
    // Only the agent-role requester is created here; decide() re-resolves it.
    requesterCapabilities: async (requester) => {
      if (requester.kind !== 'agentRole') return null;
      const res = await resolveApprovalRequester({ db, siteId, cache }, requester);
      return res.allowed ? res.capabilities : null;
    },
    audit: (event, metadata) => void audit(event, metadata),
  });
  const gitProvider = await args.resolveProvider(row);
  const repo = parseRepoFullName(row.repoFullName);
  return scheduleReconcile(cache, siteId, integrationId, trigger.sha, async (sha) => {
    await reconcileCommit(
      { db, siteId, integrationId, provider: gitProvider, repo, importer, schemaService, audit },
      sha,
    );
  });
}
