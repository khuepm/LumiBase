import { describe, it, expect } from 'vitest';
import type { ConfigManifest } from '@lumibase/contracts/schemas';
import type { AccessExportManifest } from '../../../services/access-export';
import {
  GITOPS_ACCESS_PATH,
  exportToRepo,
  redactAccess,
  serializeRepoLayout,
  syncBranchName,
} from '../gitops-export';
import { GITOPS_INTENTS_PATH, GITOPS_SCHEMA_PATH } from '../constants';
import { parseIntentConfig } from '../gitops';
import { parseSchemaFile } from '../gitops-schema';
import { FakeGitProvider } from './fake-git-provider';

const repo = { owner: 'acme', repo: 'site' };
const NOW = new Date('2026-12-19T04:55:01.123Z');

const schema = (extraField?: object): ConfigManifest =>
  ({
    version: 'lumibase.config@v1',
    exportedAt: '2026-12-19T00:00:00.000Z',
    collections: [{ name: 'posts', label: 'Posts' }],
    fields: [
      { collection: 'posts', field: 'title', type: 'string', interface: 'input' },
      ...(extraField ? [extraField] : []),
    ],
    relations: [],
    webhooks: [{ name: 'hook', url: 'https://x.test', actions: [], collections: [], headers: { Authorization: 'Bearer secret' }, status: 'active' }],
    settings: [{ key: 'smtp.password', value: 'hunter2', scope: 'site' }],
  }) as unknown as ConfigManifest;

const intents = [
  { name: 'z-fresh', collection: 'posts', rules: [{ type: 'freshness', maxAgeDays: 30 }], schedule: '0 0 * * *', budget: {}, autonomyCap: 2, maintenanceWindow: null },
  { name: 'a-fresh', collection: 'posts', rules: [{ type: 'freshness', maxAgeDays: 7 }], schedule: '0 0 * * *', budget: {}, autonomyCap: 1, maintenanceWindow: null },
];

const access = {
  schema: 'lumibase.access@v1',
  exportedAt: '2026-12-19T00:00:00.000Z',
  roles: [{ ref: 'role:editor', key: 'editor', systemKey: null, name: 'Editor', description: null, icon: null, parent: null, adminAccess: false, appAccess: true }],
  policies: [],
  bindings: {
    rolePolicies: [],
    userRoles: [{ userId: 'u_secret_person', role: 'role:editor', primary: true }],
    userPolicies: [],
    apiKeyRoles: [{ apiKey: 'key:ci', role: 'role:editor', priority: 0 }],
    apiKeyPolicies: [],
  },
  apiKeys: [{ ref: 'key:ci', name: 'CI', description: null, prefix: 'lbk_live_abc', expiresAt: null, revokedAt: null, metadata: {} }],
} as unknown as AccessExportManifest;

const layout = (extraField?: object) => serializeRepoLayout({ schema: schema(extraField), intents, access });

describe('serializeRepoLayout', () => {
  it('is deterministic and timestamp-free', () => {
    const a = layout();
    const b = serializeRepoLayout({ schema: { ...schema(), exportedAt: '2030-01-01T00:00:00.000Z' }, intents: [...intents].reverse(), access });
    expect(a).toEqual(b);
    expect(a.map((f) => f.path)).toEqual([GITOPS_ACCESS_PATH, GITOPS_INTENTS_PATH, GITOPS_SCHEMA_PATH]);
    for (const f of a) expect(f.content.endsWith('\n')).toBe(true);
    expect(a.find((f) => f.path === GITOPS_SCHEMA_PATH)!.content).not.toContain('exportedAt');
  });

  it('never exports secrets: webhooks, settings, API keys, user or key bindings', () => {
    const text = layout().map((f) => f.content).join('\n');
    for (const secret of ['Bearer secret', 'hunter2', 'smtp.password', 'lbk_live_abc', 'u_secret_person', 'key:ci']) {
      expect(text).not.toContain(secret);
    }
    expect(Object.keys(redactAccess(access))).toEqual(['schema', 'roles', 'policies', 'bindings']);
  });

  it('round-trips: the exported files parse back with the sync readers', () => {
    const files = layout();
    const intentsText = files.find((f) => f.path === GITOPS_INTENTS_PATH)!.content;
    const parsedIntents = parseIntentConfig(intentsText);
    expect(parsedIntents.errors).toEqual([]);
    expect(parsedIntents.intents.map((i) => i.name)).toEqual(['a-fresh', 'z-fresh']);
    const parsedSchema = parseSchemaFile(files.find((f) => f.path === GITOPS_SCHEMA_PATH)!.content);
    expect(parsedSchema.errors).toEqual([]);
    expect(parsedSchema.ignored).toEqual([]);
  });
});

describe('syncBranchName', () => {
  it('is a sortable, ref-safe lumibase/sync-<timestamp>', () => {
    expect(syncBranchName(NOW)).toBe('lumibase/sync-20261219T045501Z');
  });
});

describe('exportToRepo', () => {
  it('opens a PR on a new sync branch and never writes the default branch', async () => {
    const git = new FakeGitProvider();
    const mainSha = await git.getBranchHead(repo, 'main');
    const res = await exportToRepo(git, repo, layout(), { now: NOW, triggeredBy: 'test' });
    expect(res).toMatchObject({ status: 'opened', base: 'main', branch: 'lumibase/sync-20261219T045501Z', prNumber: 1 });
    expect(await git.getBranchHead(repo, 'main')).toBe(mainSha);
    expect(git.writes.some((w) => w === 'commit:main')).toBe(false);
    expect(git.prs[0]).toMatchObject({ head: 'lumibase/sync-20261219T045501Z', base: 'main', draft: false });
  });

  it('a no-op export opens nothing', async () => {
    const files = layout();
    const git = new FakeGitProvider('main', Object.fromEntries(files.map((f) => [f.path, f.content])));
    const res = await exportToRepo(git, repo, files, { now: NOW, triggeredBy: 'test' });
    expect(res.status).toBe('no_changes');
    expect(git.writes).toEqual([]);
  });

  it('adding a field produces a PR that changes only schema.json, and merging it makes the next export a no-op', async () => {
    const before = layout();
    const git = new FakeGitProvider('main', Object.fromEntries(before.map((f) => [f.path, f.content])));
    const after = layout({ collection: 'posts', field: 'subtitle', type: 'string', interface: 'input' });
    const res = await exportToRepo(git, repo, after, { now: NOW, triggeredBy: 'test' });
    expect(res.status).toBe('opened');
    if (res.status !== 'opened') return;
    expect(res.files).toEqual([{ path: GITOPS_SCHEMA_PATH, change: 'updated' }]);
    git.merge(res.prNumber);
    const again = await exportToRepo(git, repo, after, { now: NOW, triggeredBy: 'test' });
    expect(again.status).toBe('no_changes');
  });

  it('picks a free branch name when the timestamp branch already exists', async () => {
    const git = new FakeGitProvider();
    await git.createBranch(repo, 'lumibase/sync-20261219T045501Z', (await git.getBranchHead(repo, 'main'))!);
    const res = await exportToRepo(git, repo, layout(), { now: NOW, triggeredBy: 'test' });
    expect(res).toMatchObject({ status: 'opened', branch: 'lumibase/sync-20261219T045501Z-2' });
  });

  it('updates the open sync PR instead of opening another', async () => {
    const git = new FakeGitProvider();
    const first = await exportToRepo(git, repo, layout(), { now: NOW, triggeredBy: 'test' });
    if (first.status !== 'opened') throw new Error('expected opened');
    const second = await exportToRepo(
      git,
      repo,
      layout({ collection: 'posts', field: 'subtitle', type: 'string', interface: 'input' }),
      { now: new Date('2026-12-19T06:00:00Z'), triggeredBy: 'test', previous: { branch: first.branch, prNumber: first.prNumber } },
    );
    expect(second).toMatchObject({ status: 'updated', branch: first.branch, prNumber: first.prNumber });
    expect(git.prs).toHaveLength(1);
    // Same content again on the open PR → nothing to do.
    const third = await exportToRepo(
      git,
      repo,
      layout({ collection: 'posts', field: 'subtitle', type: 'string', interface: 'input' }),
      { now: NOW, triggeredBy: 'test', previous: { branch: first.branch, prNumber: first.prNumber } },
    );
    expect(third.status).toBe('no_changes');
  });

  it('opens a new PR once the previous one was merged', async () => {
    const git = new FakeGitProvider();
    const first = await exportToRepo(git, repo, layout(), { now: NOW, triggeredBy: 'test' });
    if (first.status !== 'opened') throw new Error('expected opened');
    git.merge(first.prNumber);
    const next = await exportToRepo(
      git,
      repo,
      layout({ collection: 'posts', field: 'subtitle', type: 'string', interface: 'input' }),
      { now: new Date('2026-12-20T00:00:00Z'), triggeredBy: 'test', previous: { branch: first.branch, prNumber: first.prNumber } },
    );
    expect(next).toMatchObject({ status: 'opened', prNumber: 2 });
  });

  it('never treats the default branch as a reusable sync branch', async () => {
    const git = new FakeGitProvider();
    const res = await exportToRepo(git, repo, layout(), {
      now: NOW,
      triggeredBy: 'test',
      previous: { branch: 'main', prNumber: 99 },
    });
    expect(res.status).toBe('opened');
    expect(git.writes.includes('commit:main')).toBe(false);
  });

  it('creates a draft PR when asked', async () => {
    const git = new FakeGitProvider();
    await exportToRepo(git, repo, layout(), { now: NOW, triggeredBy: 'test', draft: true });
    expect(git.prs[0]!.draft).toBe(true);
  });
});
