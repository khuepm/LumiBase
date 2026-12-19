/**
 * GitOps write-back (#349) — serialize the site's schema, intents and access
 * definitions into the repo layout and propose them as a pull request.
 *
 * Repo layout (the same files `syncFromRepo` reads back):
 *   lumibase/schema.json   config manifest, schema scope (collections, fields, relations)
 *   lumibase/intents.json  content intents, sorted by name
 *   lumibase/access.json   roles, policies and role→policy bindings (export only)
 *
 * Guarantees:
 *   - Deterministic: arrays sorted by stable key, object keys sorted, two-space
 *     JSON with a trailing newline, no timestamps. Exporting an unchanged site
 *     produces byte-identical files, so a no-op export opens nothing.
 *   - No secrets: the schema scope carries no webhooks or settings; access is
 *     limited to roles and policies — no API keys, no user or API-key
 *     bindings (per-environment identity, never promoted through Git).
 *   - Never pushes to the default branch: changes land on a
 *     `lumibase/sync-<timestamp>` branch and a PR proposes them. An open sync
 *     PR from an earlier export is updated instead of opening another; a branch
 *     name that already exists gets a numeric suffix.
 *   - The Git token is the integration's stored credential, resolved by the
 *     provider factory; it never appears in results, audit metadata or errors.
 */
import type { ConfigManifest } from '@lumibase/contracts/schemas';
import type { AccessExportManifest } from '../../services/access-export';
import { canonicalize } from '../../services/config-serialize';
import { intentInputSchema } from '../../services/intent-service';
import { GITOPS_INTENTS_PATH, GITOPS_SCHEMA_PATH } from './constants';
import {
  ProviderApiError,
  type CommitFile,
  type GitProvider,
  type RepoRef,
} from './providers/types';

export const GITOPS_ACCESS_PATH = 'lumibase/access.json';
export const GITOPS_SYNC_BRANCH_PREFIX = 'lumibase/sync-';

/** Stable JSON text: sorted keys, two-space indent, trailing newline. */
export function stableJsonText(value: unknown): string {
  return `${JSON.stringify(canonicalize(value), null, 2)}\n`;
}

/** The intent columns that round-trip through `intentInputSchema`. */
export interface IntentRowLike {
  name: string;
  collection: string;
  rules: unknown;
  schedule: string;
  budget: unknown;
  autonomyCap: number;
  maintenanceWindow?: unknown;
}

/** Normalize an intent row to its declarative input shape (or null if invalid). */
export function serializeIntent(row: IntentRowLike): Record<string, unknown> | null {
  const parsed = intentInputSchema.safeParse({
    name: row.name,
    collection: row.collection,
    rules: row.rules,
    schedule: row.schedule,
    budget: row.budget ?? {},
    autonomyCap: row.autonomyCap,
    ...(row.maintenanceWindow ? { maintenanceWindow: row.maintenanceWindow } : {}),
  });
  if (!parsed.success) return null;
  const out: Record<string, unknown> = { ...parsed.data };
  if (out['maintenanceWindow'] == null) delete out['maintenanceWindow'];
  return out;
}

/** Roles + policies + role→policy bindings only; never keys or user bindings. */
export function redactAccess(access: AccessExportManifest): Record<string, unknown> {
  const byRef = <T extends { ref: string }>(rows: T[]) =>
    [...rows].sort((a, b) => a.ref.localeCompare(b.ref));
  return {
    schema: access.schema,
    roles: byRef(access.roles),
    policies: byRef(access.policies).map((p) => ({
      ...p,
      permissions: [...p.permissions].sort((a, b) =>
        `${a.collection}:${a.action}`.localeCompare(`${b.collection}:${b.action}`),
      ),
    })),
    bindings: {
      rolePolicies: [...access.bindings.rolePolicies].sort((a, b) =>
        `${a.role}:${a.policy}`.localeCompare(`${b.role}:${b.policy}`),
      ),
    },
  };
}

export interface RepoLayoutInput {
  schema: ConfigManifest;
  intents: IntentRowLike[];
  access: AccessExportManifest | null;
}

/** The files an export writes, in path order. Pure and deterministic. */
export function serializeRepoLayout(input: RepoLayoutInput): CommitFile[] {
  const { exportedAt: _drop, webhooks: _w, settings: _s, ...schema } = input.schema;
  const intents = input.intents
    .map(serializeIntent)
    .filter((i): i is Record<string, unknown> => i !== null)
    .sort((a, b) => String(a['name']).localeCompare(String(b['name'])));
  const files: CommitFile[] = [
    { path: GITOPS_SCHEMA_PATH, content: stableJsonText({ ...schema, webhooks: [], settings: [] }) },
    { path: GITOPS_INTENTS_PATH, content: stableJsonText(intents) },
  ];
  if (input.access) {
    files.push({ path: GITOPS_ACCESS_PATH, content: stableJsonText(redactAccess(input.access)) });
  }
  return files.sort((a, b) => a.path.localeCompare(b.path));
}

/** `lumibase/sync-20261219T045501Z` — sortable, ref-safe. */
export function syncBranchName(now: Date): string {
  const iso = now.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  return `${GITOPS_SYNC_BRANCH_PREFIX}${iso}`;
}

export interface PreviousExport {
  branch: string;
  prNumber: number;
}

export interface ExportOptions {
  now: Date;
  /** Target branch for the PR; defaults to the repo's default branch. */
  base?: string;
  draft?: boolean;
  /** Who triggered it, for the PR body ("Studio user", "git-sync agent"). */
  triggeredBy: string;
  /** The last export's PR; updated instead of opening a new one while open. */
  previous?: PreviousExport | null;
}

export type ExportResult =
  | {
      status: 'no_changes';
      base: string;
      branch: string | null;
      prNumber: number | null;
      url: string | null;
    }
  | {
      status: 'opened' | 'updated';
      base: string;
      branch: string;
      prNumber: number;
      url: string | null;
      commitSha: string;
      files: { path: string; change: 'created' | 'updated' }[];
    };

type ExportProvider = Pick<
  GitProvider,
  | 'getDefaultBranch'
  | 'getBranchHead'
  | 'createBranch'
  | 'commitFiles'
  | 'createPullRequest'
  | 'getFileContents'
  | 'getPullRequest'
>;

async function changedFiles(
  provider: ExportProvider,
  repo: RepoRef,
  files: CommitFile[],
  ref: string,
): Promise<{ path: string; change: 'created' | 'updated'; file: CommitFile }[]> {
  const out: { path: string; change: 'created' | 'updated'; file: CommitFile }[] = [];
  for (const file of files) {
    const current = await provider.getFileContents(repo, file.path, ref);
    if (current === file.content) continue;
    out.push({ path: file.path, change: current === null ? 'created' : 'updated', file });
  }
  return out;
}

function prBody(files: { path: string; change: string }[], triggeredBy: string): string {
  return [
    'Exported from LumiBase.',
    '',
    ...files.map((f) => `- \`${f.path}\` (${f.change})`),
    '',
    `Triggered by: ${triggeredBy}.`,
    'Merging this PR and syncing again changes nothing on the site: these files describe its current state.',
    'API keys, tokens, user and key bindings, webhooks and settings are never exported.',
  ].join('\n');
}

/**
 * Write the layout to a sync branch and propose it. Returns `no_changes` when
 * the repo (or the open sync PR) already holds exactly these files.
 */
export async function exportToRepo(
  provider: ExportProvider,
  repo: RepoRef,
  files: CommitFile[],
  opts: ExportOptions,
): Promise<ExportResult> {
  const base = opts.base ?? (await provider.getDefaultBranch(repo));

  // Keep committing to the earlier export's PR while it is open. Only a branch
  // this module created qualifies — never the base or any other branch.
  if (
    opts.previous &&
    opts.previous.branch.startsWith(GITOPS_SYNC_BRANCH_PREFIX) &&
    opts.previous.branch !== base
  ) {
    let open = false;
    try {
      const pr = await provider.getPullRequest(repo, opts.previous.prNumber);
      open = pr.state === 'open';
    } catch {
      open = false;
    }
    const head = open ? await provider.getBranchHead(repo, opts.previous.branch) : null;
    if (open && head) {
      const changes = await changedFiles(provider, repo, files, opts.previous.branch);
      if (changes.length === 0) {
        return {
          status: 'no_changes',
          base,
          branch: opts.previous.branch,
          prNumber: opts.previous.prNumber,
          url: null,
        };
      }
      const commit = await provider.commitFiles(repo, {
        branch: opts.previous.branch,
        parentSha: head,
        message: 'chore(lumibase): update exported config',
        files: changes.map((c) => c.file),
      });
      return {
        status: 'updated',
        base,
        branch: opts.previous.branch,
        prNumber: opts.previous.prNumber,
        url: null,
        commitSha: commit.sha,
        files: changes.map(({ path, change }) => ({ path, change })),
      };
    }
  }

  const baseSha = await provider.getBranchHead(repo, base);
  if (!baseSha) throw new ProviderApiError(`Base branch ${base} not found`, 404);
  const changes = await changedFiles(provider, repo, files, baseSha);
  if (changes.length === 0) {
    return { status: 'no_changes', base, branch: null, prNumber: null, url: null };
  }

  // Find a free branch name; never reuse (or force) an existing branch.
  const stem = syncBranchName(opts.now);
  let branch = stem;
  for (let attempt = 1; ; attempt++) {
    if (attempt > 5) throw new ProviderApiError('Could not find a free sync branch name', 409);
    try {
      await provider.createBranch(repo, branch, baseSha);
      break;
    } catch (e) {
      if (e instanceof ProviderApiError && e.status === 409) {
        branch = `${stem}-${attempt + 1}`;
        continue;
      }
      throw e;
    }
  }

  const commit = await provider.commitFiles(repo, {
    branch,
    parentSha: baseSha,
    message: 'chore(lumibase): export schema, intents and access config',
    files: changes.map((c) => c.file),
  });
  const pr = await provider.createPullRequest(repo, {
    head: branch,
    base,
    title: 'LumiBase: sync config from the CMS',
    body: prBody(changes, opts.triggeredBy),
    draft: opts.draft ?? false,
  });
  return {
    status: 'opened',
    base,
    branch,
    prNumber: pr.number,
    url: pr.url,
    commitSha: commit.sha,
    files: changes.map(({ path, change }) => ({ path, change })),
  };
}
