/**
 * In-memory {@link GitProvider} for tests: branches are snapshots of a file
 * map, commits are counters, PRs are records. No network, no real repository.
 * It refuses a commit whose parent is not the branch head (like a non-forced
 * ref update) and records every write so tests can assert what was touched.
 */
import type { CiRunResource, PullRequestResource } from '@lumibase/contracts/schemas';
import {
  ProviderApiError,
  type CommitFilesInput,
  type CreatePullRequestInput,
  type GitProvider,
  type RepoRef,
  type WebhookVerifyResult,
} from '../providers/types';

interface Branch {
  sha: string;
  files: Map<string, string>;
}

export interface FakePr {
  number: number;
  head: string;
  base: string;
  title: string;
  body: string;
  draft: boolean;
  state: 'open' | 'closed' | 'merged';
}

export class FakeGitProvider implements GitProvider {
  readonly name = 'github' as const;
  readonly branches = new Map<string, Branch>();
  readonly prs: FakePr[] = [];
  readonly writes: string[] = [];
  readonly logs = new Map<string, string>();
  readonly statuses: { sha: string; state: string; context?: string; description?: string }[] = [];
  private seq = 0;

  constructor(
    readonly defaultBranch = 'main',
    files: Record<string, string> = {},
  ) {
    this.branches.set(defaultBranch, { sha: this.nextSha(), files: new Map(Object.entries(files)) });
  }

  private nextSha(): string {
    return `sha${String(++this.seq).padStart(4, '0')}`;
  }

  /** Simulate a merge of `head` into `base` (fast-forward the file map). */
  merge(prNumber: number): void {
    const pr = this.prs.find((p) => p.number === prNumber)!;
    const head = this.branches.get(pr.head)!;
    this.branches.set(pr.base, { sha: this.nextSha(), files: new Map(head.files) });
    pr.state = 'merged';
  }

  async getDefaultBranch(): Promise<string> {
    return this.defaultBranch;
  }
  async getBranchHead(_repo: RepoRef, branch: string): Promise<string | null> {
    return this.branches.get(branch)?.sha ?? null;
  }
  async createBranch(_repo: RepoRef, branch: string, fromSha: string): Promise<void> {
    if (this.branches.has(branch)) throw new ProviderApiError(`Branch ${branch} already exists`, 409);
    const source = [...this.branches.values()].find((b) => b.sha === fromSha);
    if (!source) throw new ProviderApiError('unknown sha', 422);
    this.writes.push(`branch:${branch}`);
    this.branches.set(branch, { sha: fromSha, files: new Map(source.files) });
  }
  async commitFiles(_repo: RepoRef, input: CommitFilesInput): Promise<{ sha: string }> {
    const b = this.branches.get(input.branch);
    if (!b) throw new ProviderApiError('no branch', 404);
    if (b.sha !== input.parentSha) throw new ProviderApiError('moved', 409);
    for (const f of input.files) b.files.set(f.path, f.content);
    b.sha = this.nextSha();
    this.writes.push(`commit:${input.branch}`);
    return { sha: b.sha };
  }
  async createPullRequest(_repo: RepoRef, input: CreatePullRequestInput) {
    const number = this.prs.length + 1;
    this.prs.push({ number, ...input, draft: input.draft ?? false, state: 'open' });
    this.writes.push(`pr:${number}`);
    return { number, url: `https://git.example.test/pr/${number}` };
  }
  async getFileContents(_repo: RepoRef, path: string, ref?: string): Promise<string | null> {
    const branch =
      this.branches.get(ref ?? this.defaultBranch) ??
      [...this.branches.values()].find((b) => b.sha === ref);
    return branch?.files.get(path) ?? null;
  }
  async getPullRequest(_repo: RepoRef, number: number): Promise<PullRequestResource> {
    const pr = this.prs.find((p) => p.number === number);
    if (!pr) throw new ProviderApiError('not found', 404);
    return {
      id: `pr_${number}`,
      number,
      title: pr.title,
      state: pr.state,
      ciStatus: 'unknown',
      mergeable: null,
      headSha: this.branches.get(pr.head)?.sha ?? '',
      author: null,
      previewUrl: null,
      updatedAt: new Date(0).toISOString(),
    } as PullRequestResource;
  }
  async listPullRequests(): Promise<PullRequestResource[]> {
    return [];
  }
  async listCheckRuns() {
    return [];
  }
  async getCiRun(): Promise<CiRunResource> {
    throw new ProviderApiError('not implemented', 501);
  }
  async getJobLogs(_repo: RepoRef, runId: string): Promise<string> {
    return this.logs.get(runId) ?? '';
  }
  async postCommitStatus(
    _repo: RepoRef,
    sha: string,
    status: { state: string; context?: string; description?: string },
  ): Promise<void> {
    this.statuses.push({ sha, ...status });
    this.writes.push('status');
  }
  async verifyWebhook(): Promise<WebhookVerifyResult> {
    return { valid: false, event: null, deliveryId: null };
  }
}
