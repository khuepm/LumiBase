import { describe, expect, it } from 'vitest';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { gitIntegrations } from '@lumibase/database';
import { parseConfigText, readConfigFile } from '../config-file';
import { parseIntentConfig } from '../gitops';
import { parseSchemaFile } from '../gitops-schema';
import { detectMergeTrigger, mergeTriggerFor, scheduleReconcile } from '../gitops-trigger';
import { FakeGitProvider } from './fake-git-provider';

const repo = { owner: 'acme', repo: 'site' };
const SHA = 'a'.repeat(40);

const ghPush = (ref: string, after = SHA) => ({
  ref,
  after,
  repository: { full_name: 'acme/site', default_branch: 'main' },
});

describe('detectMergeTrigger (#350)', () => {
  it('fires on a GitHub push to the default branch', () => {
    expect(detectMergeTrigger('github', 'push', ghPush('refs/heads/main'))).toEqual({ branch: 'main', sha: SHA, kind: 'push' });
  });

  it('ignores pushes to other branches, tags and branch deletions', () => {
    expect(detectMergeTrigger('github', 'push', ghPush('refs/heads/feature'))).toBeNull();
    expect(detectMergeTrigger('github', 'push', ghPush('refs/tags/v1'))).toBeNull();
    expect(detectMergeTrigger('github', 'push', ghPush('refs/heads/main', '0'.repeat(40)))).toBeNull();
  });

  it('honours a configured tracked branch over the default branch', () => {
    expect(detectMergeTrigger('github', 'push', ghPush('refs/heads/main'), 'release')).toBeNull();
    expect(detectMergeTrigger('github', 'push', ghPush('refs/heads/release'), 'release')?.branch).toBe('release');
  });

  it('fires on a merged GitHub PR into the tracked branch, not a closed one', () => {
    const pr = (merged: boolean, base = 'main') => ({
      action: 'closed',
      pull_request: { merged, base: { ref: base }, merge_commit_sha: SHA },
      repository: { default_branch: 'main' },
    });
    expect(detectMergeTrigger('github', 'pull_request', pr(true))).toEqual({ branch: 'main', sha: SHA, kind: 'merged' });
    expect(detectMergeTrigger('github', 'pull_request', pr(false))).toBeNull();
    expect(detectMergeTrigger('github', 'pull_request', pr(true, 'dev'))).toBeNull();
  });

  it('ignores unrelated GitHub events', () => {
    expect(detectMergeTrigger('github', 'workflow_run', ghPush('refs/heads/main'))).toBeNull();
  });

  it('fires on a GitLab push and merged MR', () => {
    const project = { default_branch: 'main', path_with_namespace: 'acme/site' };
    expect(detectMergeTrigger('gitlab', 'Push Hook', { ref: 'refs/heads/main', after: SHA, project })?.kind).toBe('push');
    expect(
      detectMergeTrigger('gitlab', 'Merge Request Hook', {
        project,
        object_attributes: { action: 'merge', target_branch: 'main', merge_commit_sha: SHA },
      }),
    ).toEqual({ branch: 'main', sha: SHA, kind: 'merged' });
    expect(
      detectMergeTrigger('gitlab', 'Merge Request Hook', {
        project,
        object_attributes: { action: 'open', target_branch: 'main', merge_commit_sha: SHA },
      }),
    ).toBeNull();
  });
});

describe('mergeTriggerFor', () => {
  const row = (syncConfig: Record<string, unknown> | null) =>
    ({ id: 'gi_1', syncConfig }) as unknown as typeof gitIntegrations.$inferSelect;

  it('is on by default and off with autoSync: false', () => {
    expect(mergeTriggerFor(row(null), 'github', 'push', ghPush('refs/heads/main'))).not.toBeNull();
    expect(mergeTriggerFor(row({ autoSync: false }), 'github', 'push', ghPush('refs/heads/main'))).toBeNull();
  });

  it('reads the tracked branch from sync_config.branch', () => {
    expect(mergeTriggerFor(row({ branch: 'release' }), 'github', 'push', ghPush('refs/heads/main'))).toBeNull();
    expect(mergeTriggerFor(row({ branch: 'release' }), 'github', 'push', ghPush('refs/heads/release'))).not.toBeNull();
  });
});

describe('scheduleReconcile coalescing', () => {
  it('reconciles a commit once, even when push and PR-merged both arrive', async () => {
    const cache = new MemoryCacheProvider();
    const seen: string[] = [];
    expect(await scheduleReconcile(cache, 's', 'i', 'sha1', async (s) => void seen.push(s))).toBe('ran');
    expect(await scheduleReconcile(cache, 's', 'i', 'sha1', async (s) => void seen.push(s))).toBe('duplicate');
    expect(seen).toEqual(['sha1']);
  });

  it('collapses a burst of merges into one more run for the newest commit', async () => {
    const cache = new MemoryCacheProvider();
    const seen: string[] = [];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const first = scheduleReconcile(cache, 's', 'i', 'sha1', async (s) => {
      seen.push(s);
      if (s === 'sha1') await gate;
    });
    // Let the first run start and hold the lock.
    await new Promise((r) => setTimeout(r, 0));
    expect(await scheduleReconcile(cache, 's', 'i', 'sha2', async () => undefined)).toBe('coalesced');
    expect(await scheduleReconcile(cache, 's', 'i', 'sha3', async () => undefined)).toBe('coalesced');
    release();
    expect(await first).toBe('ran');
    expect(seen).toEqual(['sha1', 'sha3']);
  });

  it('keeps integrations independent and releases the lock after a failure', async () => {
    const cache = new MemoryCacheProvider();
    await expect(
      scheduleReconcile(cache, 's', 'i', 'sha1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    // The failed sha is marked done (no retry storm); the lock is free again.
    expect(await scheduleReconcile(cache, 's', 'i', 'sha1', async () => undefined)).toBe('duplicate');
    expect(await scheduleReconcile(cache, 's', 'i', 'sha2', async () => undefined)).toBe('ran');
    expect(await scheduleReconcile(cache, 's', 'other', 'sha1', async () => undefined)).toBe('ran');
  });
});

describe('YAML config files (#350)', () => {
  it('parses YAML intents the same as JSON', () => {
    const yaml = 'name: fresh-posts\ncollection: posts\nrules:\n  - type: freshness\n    maxAgeDays: 30\nschedule: "0 0 * * *"\n';
    const json = JSON.stringify({ name: 'fresh-posts', collection: 'posts', rules: [{ type: 'freshness', maxAgeDays: 30 }], schedule: '0 0 * * *' });
    const a = parseIntentConfig(yaml, 'lumibase/intents.yaml');
    const b = parseIntentConfig(json, 'lumibase/intents.json');
    expect(a.errors).toEqual([]);
    expect(a.intents).toEqual(b.intents);
  });

  it('parses a YAML schema manifest', () => {
    const parsed = parseSchemaFile('version: lumibase.config@v1\ncollections: []\n', 'lumibase/schema.yml');
    expect(parsed.errors).toEqual([]);
    expect(parsed.manifest).toMatchObject({ version: 'lumibase.config@v1' });
  });

  it('refuses aliases (billion-laughs) and custom tags', () => {
    const bomb = 'a: &a [x, x]\nb: [*a, *a]\n';
    const res = parseConfigText(bomb, 'lumibase/intents.yaml');
    expect(res.ok).toBe(false);
    expect(parseConfigText('a: !!js/function "x"\n', 'x.yaml').ok).toBe(false);
  });

  it('keeps YAML-1.1 surprises out: yes/no stay strings', () => {
    const res = parseConfigText('flag: yes\n', 'x.yaml');
    expect(res).toEqual({ ok: true, value: { flag: 'yes' } });
  });

  it('reports invalid YAML without throwing', () => {
    const res = parseConfigText('a: [1, 2\n', 'lumibase/intents.yaml');
    expect(res.ok).toBe(false);
    expect(!res.ok && res.error).toMatch(/not valid YAML/);
  });

  it('refuses two variants of the same file instead of picking one', async () => {
    const git = new FakeGitProvider('main', {
      'lumibase/intents.json': '[]',
      'lumibase/intents.yaml': '[]',
    });
    const file = await readConfigFile(git, repo, 'lumibase/intents.json', 'main');
    expect(file.found && 'error' in file && file.error).toMatch(/keep exactly one/);
  });

  it('finds the .yml variant when it is the only one', async () => {
    const git = new FakeGitProvider('main', { 'lumibase/schema.yml': 'collections: []\n' });
    const file = await readConfigFile(git, repo, 'lumibase/schema.json', 'main');
    expect(file).toEqual({ found: true, path: 'lumibase/schema.yml', raw: 'collections: []\n' });
  });
});
