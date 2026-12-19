import { describe, it, expect } from 'vitest';
import { GitHubProvider } from '../providers/github';
import { GitLabProvider } from '../providers/gitlab';
import { parseRepoFullName, ProviderApiError } from '../providers/types';

function jsonResponse(data: unknown, ok = true, status = 200): Response {
  return {
    ok,
    status,
    json: async () => data,
    text: async () => JSON.stringify(data),
  } as unknown as Response;
}

describe('parseRepoFullName', () => {
  it('splits owner/repo and group/subgroup/repo', () => {
    expect(parseRepoFullName('acme/site')).toEqual({
      owner: 'acme',
      repo: 'site',
    });
    expect(parseRepoFullName('g/sub/proj')).toEqual({
      owner: 'g/sub',
      repo: 'proj',
    });
  });
  it('rejects malformed input', () => {
    expect(() => parseRepoFullName('noslash')).toThrow(ProviderApiError);
  });
});

describe('GitHub + GitLab adapters normalise to the same PullRequest shape', () => {
  const repo = { owner: 'acme', repo: 'site' };

  it('GitHub listPullRequests', async () => {
    const fetchFn = (async () =>
      jsonResponse([
        {
          number: 7,
          title: 'Add hero',
          state: 'open',
          merged_at: null,
          mergeable: true,
          head: { sha: 'abc123' },
          user: { login: 'octocat' },
          updated_at: '2026-01-01T00:00:00Z',
        },
      ])) as unknown as typeof fetch;
    const gh = new GitHubProvider({ token: 't', fetchFn });
    const prs = await gh.listPullRequests(repo);
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({
      number: 7,
      title: 'Add hero',
      state: 'open',
      headSha: 'abc123',
      author: 'octocat',
    });
  });

  it('GitLab listPullRequests (merge requests)', async () => {
    const fetchFn = (async () =>
      jsonResponse([
        {
          iid: 12,
          title: 'Fix nav',
          state: 'opened',
          merge_status: 'can_be_merged',
          sha: 'def456',
          author: { username: 'tanuki' },
          updated_at: '2026-01-02T00:00:00Z',
        },
      ])) as unknown as typeof fetch;
    const gl = new GitLabProvider({ token: 't', fetchFn });
    const prs = await gl.listPullRequests(repo);
    expect(prs).toHaveLength(1);
    expect(prs[0]).toMatchObject({
      number: 12,
      title: 'Fix nav',
      state: 'open',
      mergeable: true,
      headSha: 'def456',
      author: 'tanuki',
    });
  });

  it('surfaces a ProviderApiError on non-2xx', async () => {
    const fetchFn = (async () =>
      jsonResponse({ message: 'nope' }, false, 401)) as unknown as typeof fetch;
    const gh = new GitHubProvider({ token: 't', fetchFn });
    await expect(gh.listPullRequests(repo)).rejects.toBeInstanceOf(
      ProviderApiError,
    );
  });

  it('getFileContents decodes base64 (GitHub) and returns null on 404', async () => {
    const okFetch = (async () =>
      jsonResponse({
        content: Buffer.from('hello').toString('base64'),
        encoding: 'base64',
      })) as unknown as typeof fetch;
    const gh = new GitHubProvider({ token: 't', fetchFn: okFetch });
    expect(await gh.getFileContents(repo, 'README.md')).toBe('hello');

    const notFound = (async () =>
      jsonResponse({}, false, 404)) as unknown as typeof fetch;
    const gh404 = new GitHubProvider({ token: 't', fetchFn: notFound });
    expect(await gh404.getFileContents(repo, 'missing')).toBeNull();
  });
});

describe('write-back methods (#349) — recorded fetch, no network', () => {
  const repo = { owner: 'acme', repo: 'site' };
  type Call = { url: string; method: string; body: unknown; headers: Record<string, string> };

  function recorder(responses: Record<string, { status?: number; body: unknown }>) {
    const calls: Call[] = [];
    const fetchFn = (async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({
        url,
        method,
        body: init?.body ? JSON.parse(String(init.body)) : undefined,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      const key = Object.keys(responses).find((k) => `${method} ${url}`.includes(k));
      const r = key ? responses[key]! : { status: 404, body: {} };
      const status = r.status ?? 200;
      return jsonResponse(r.body, status < 400, status);
    }) as unknown as typeof fetch;
    return { calls, fetchFn };
  }

  it('GitHub: commit via trees/commits and a non-forced ref update, then a PR', async () => {
    const { calls, fetchFn } = recorder({
      'GET https://api.github.com/repos/acme/site/git/commits/base1': { body: { tree: { sha: 'tree0' } } },
      'POST https://api.github.com/repos/acme/site/git/trees': { body: { sha: 'tree1' } },
      'POST https://api.github.com/repos/acme/site/git/commits': { body: { sha: 'c1' } },
      'PATCH https://api.github.com/repos/acme/site/git/refs/heads/lumibase/sync-1': { body: {} },
      'POST https://api.github.com/repos/acme/site/pulls': { body: { number: 5, html_url: 'https://github.com/acme/site/pull/5' } },
    });
    const gh = new GitHubProvider({ token: 'ghp_SECRET', fetchFn });
    const out = await gh.commitFiles(repo, {
      branch: 'lumibase/sync-1',
      parentSha: 'base1',
      message: 'm',
      files: [{ path: 'lumibase/schema.json', content: '{}\n' }],
    });
    expect(out.sha).toBe('c1');
    const patch = calls.find((c) => c.method === 'PATCH')!;
    expect(patch.body).toEqual({ sha: 'c1', force: false });
    const pr = await gh.createPullRequest(repo, { head: 'lumibase/sync-1', base: 'main', title: 't', body: 'b', draft: true });
    expect(pr).toEqual({ number: 5, url: 'https://github.com/acme/site/pull/5' });
    expect(calls.at(-1)!.body).toMatchObject({ head: 'lumibase/sync-1', base: 'main', draft: true });
  });

  it('GitHub: an existing branch maps to 409 and errors never carry the token', async () => {
    const { fetchFn } = recorder({
      'POST https://api.github.com/repos/acme/site/git/refs': { status: 422, body: { message: 'Reference already exists' } },
    });
    const gh = new GitHubProvider({ token: 'ghp_SECRET', fetchFn });
    const err = await gh.createBranch(repo, 'lumibase/sync-1', 'abc').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderApiError);
    expect((err as ProviderApiError).status).toBe(409);
    expect(String((err as Error).message)).not.toContain('ghp_SECRET');
    expect(await gh.getBranchHead(repo, 'missing')).toBeNull();
  });

  it('GitLab: commit actions create vs update, MR as draft', async () => {
    const pid = encodeURIComponent('acme/site');
    const { calls, fetchFn } = recorder({
      [`GET https://gitlab.com/api/v4/projects/${pid}/repository/branches/${encodeURIComponent('lumibase/sync-1')}`]: { body: { commit: { id: 'base1' } } },
      [`GET https://gitlab.com/api/v4/projects/${pid}/repository/files/${encodeURIComponent('lumibase/schema.json')}`]: { body: { content: btoa('{}'), encoding: 'base64' } },
      [`POST https://gitlab.com/api/v4/projects/${pid}/repository/commits`]: { body: { id: 'c9' } },
      [`POST https://gitlab.com/api/v4/projects/${pid}/merge_requests`]: { body: { iid: 3, web_url: 'https://gitlab.com/acme/site/-/merge_requests/3' } },
    });
    const gl = new GitLabProvider({ token: 'glpat-SECRET', fetchFn });
    const out = await gl.commitFiles(repo, {
      branch: 'lumibase/sync-1',
      parentSha: 'base1',
      message: 'm',
      files: [
        { path: 'lumibase/schema.json', content: '{"a":1}\n' },
        { path: 'lumibase/intents.json', content: '[]\n' },
      ],
    });
    expect(out.sha).toBe('c9');
    const commit = calls.find((c) => c.url.endsWith('/repository/commits'))!;
    expect((commit.body as { actions: { action: string; file_path: string }[] }).actions.map((a) => [a.action, a.file_path])).toEqual([
      ['update', 'lumibase/schema.json'],
      ['create', 'lumibase/intents.json'],
    ]);
    const mr = await gl.createPullRequest(repo, { head: 'lumibase/sync-1', base: 'main', title: 'Sync', body: 'b', draft: true });
    expect(mr.number).toBe(3);
    expect(calls.at(-1)!.body).toMatchObject({ source_branch: 'lumibase/sync-1', target_branch: 'main', title: 'Draft: Sync' });
  });

  it('GitLab: refuses to commit when the branch moved', async () => {
    const pid = encodeURIComponent('acme/site');
    const { fetchFn } = recorder({
      [`GET https://gitlab.com/api/v4/projects/${pid}/repository/branches/`]: { body: { commit: { id: 'other' } } },
    });
    const gl = new GitLabProvider({ token: 't', fetchFn });
    const err = await gl
      .commitFiles(repo, { branch: 'b', parentSha: 'base1', message: 'm', files: [] })
      .catch((e: unknown) => e);
    expect((err as ProviderApiError).status).toBe(409);
  });

  it('decodes non-ASCII file contents as UTF-8', async () => {
    const { fetchFn } = recorder({
      'GET https://api.github.com/repos/acme/site/contents/lumibase/schema.json': {
        body: { content: btoa(String.fromCharCode(...new TextEncoder().encode('{"label":"Bài viết"}'))), encoding: 'base64' },
      },
    });
    const gh = new GitHubProvider({ token: 't', fetchFn });
    expect(await gh.getFileContents(repo, 'lumibase/schema.json')).toBe('{"label":"Bài viết"}');
  });
});
