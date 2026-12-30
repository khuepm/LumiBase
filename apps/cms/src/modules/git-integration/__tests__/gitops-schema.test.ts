import { describe, it, expect, beforeEach } from 'vitest';
import type { ConfigDiff, ResourceDiff } from '../../../services/config-diff';
import type {
  ConfigApplyResult,
  ConfigDryRunResult,
} from '../../../services/config-import-service';
import type { ApprovalRequester } from '../../../services/approval-requester';
import { approvalDeciderFromAuth } from '../../../services/governed-capabilities';
import {
  GITOPS_SCHEMA_PATH,
  GitOpsSchemaError,
  GitOpsSchemaService,
  modeForManifest,
  overlayOnCurrent,
  parseSchemaFile,
  planSchemaFromRepo,
  stableHash,
  touchedCollections,
  type GitOpsApprovalRow,
  type GitOpsApprovalStatus,
  type GitOpsApprovalStorePort,
  type GitOpsSchemaPlanRecord,
  type SchemaImporter,
} from '../gitops-schema';

const empty = (): ResourceDiff => ({ create: 0, update: 0, unchanged: 0, delete: 0, entries: [] });

function diffWith(partial: Partial<ConfigDiff>): ConfigDiff {
  const d: ConfigDiff = {
    collections: empty(),
    fields: empty(),
    relations: empty(),
    webhooks: empty(),
    settings: empty(),
    risk: 'low',
    clean: true,
    ...partial,
  };
  return d;
}

const ADD_FIELD = diffWith({
  fields: { create: 1, update: 0, unchanged: 0, delete: 0, entries: [{ key: 'posts.subtitle', status: 'create', risk: 'low' }] },
  clean: false,
});
const DROP_FIELD = diffWith({
  fields: { create: 0, update: 0, unchanged: 0, delete: 1, entries: [{ key: 'posts.body', status: 'delete', risk: 'high' }] },
  risk: 'high',
  clean: false,
});
const CLEAN = diffWith({});

const manifestFile = (extra: Record<string, unknown> = {}) =>
  JSON.stringify({
    version: 'lumibase.config@v1',
    collections: [{ name: 'posts' }],
    fields: [{ collection: 'posts', field: 'subtitle', type: 'string', interface: 'input' }],
    relations: [],
    ...extra,
  });

class FakeImporter implements SchemaImporter {
  diff: ConfigDiff = ADD_FIELD;
  async currentSchema() {
    return { collections: [], fields: [], relations: [] };
  }
  applied: { mode: string; allowDestructive?: boolean; scope?: string }[] = [];
  dryRunCalls: { scope?: string }[] = [];
  failApply = false;
  async dryRun(_input: unknown, _mode: string, opts: { scope?: string }): Promise<ConfigDryRunResult> {
    this.dryRunCalls.push(opts);
    return { dryRun: true, valid: true, errors: [], diff: this.diff };
  }
  async apply(_input: unknown, mode: string, opts: { allowDestructive?: boolean; scope?: string }): Promise<ConfigApplyResult> {
    if (this.failApply) throw new Error('boom');
    this.applied.push({ mode, ...opts });
    // after apply the site matches the manifest
    const was = this.diff;
    this.diff = CLEAN;
    return { dryRun: false, valid: true, errors: [], diff: was, applied: { created: 1, updated: 0, deleted: 0 } };
  }
}

class FakeStore implements GitOpsApprovalStorePort {
  rows = new Map<string, GitOpsApprovalRow>();
  private seq = 0;
  async create(plan: GitOpsSchemaPlanRecord): Promise<GitOpsApprovalRow> {
    const row: GitOpsApprovalRow = {
      id: `ap_${++this.seq}`,
      status: 'pending',
      arguments: JSON.parse(JSON.stringify(plan)),
      createdAt: new Date('2026-12-19T00:00:00Z'),
      decidedAt: null,
      decidedBy: null,
      result: null,
    };
    this.rows.set(row.id, row);
    return row;
  }
  async get(id: string) {
    return this.rows.get(id);
  }
  async list(integrationId: string, status?: string) {
    return [...this.rows.values()].filter(
      (r) =>
        (!status || r.status === status) &&
        (r.arguments as Record<string, unknown>)['integrationId'] === integrationId,
    );
  }
  async transition(
    id: string,
    from: GitOpsApprovalStatus,
    to: GitOpsApprovalStatus,
    extra: { decidedBy?: string | null; result?: unknown } = {},
  ) {
    const row = this.rows.get(id);
    if (!row || row.status !== from) return undefined;
    row.status = to;
    if (extra.decidedBy !== undefined) row.decidedBy = extra.decidedBy;
    if (extra.result !== undefined) row.result = extra.result;
    return row;
  }
}

const fakeProvider = (files: Record<string, string | null>) => ({
  getFileContents: async (_repo: unknown, path: string) => files[path] ?? null,
});

const repo = { owner: 'acme', repo: 'site' };
const requestedBy: ApprovalRequester = {
  kind: 'principal',
  ref: { type: 'user', siteId: 'site_1', userId: 'u_requester' },
};
const human = { kind: 'human' as const, userId: 'u_admin', capabilities: ['admin'] };

describe('parseSchemaFile', () => {
  it('strips webhooks and settings and reports them', () => {
    const res = parseSchemaFile(
      manifestFile({ webhooks: [{ name: 'x', url: 'https://evil.test' }], settings: [{ key: 'k', value: 1 }] }),
    );
    expect(res.errors).toEqual([]);
    expect(res.ignored).toEqual(['webhooks', 'settings']);
    const m = res.manifest as Record<string, unknown>;
    expect(m['webhooks']).toEqual([]);
    expect(m['settings']).toEqual([]);
  });

  it('rejects invalid JSON and non-objects', () => {
    expect(parseSchemaFile('{ nope').errors[0]).toContain('not valid JSON');
    expect(parseSchemaFile('[]').errors[0]).toContain('manifest object');
  });

  it('drops exportedAt so the hash is content-only', async () => {
    const a = parseSchemaFile(manifestFile({ exportedAt: '2026-01-01T00:00:00Z' })).manifest;
    const b = parseSchemaFile(manifestFile({ exportedAt: '2026-06-01T00:00:00Z' })).manifest;
    expect(await stableHash(a)).toBe(await stableHash(b));
  });
});

describe('modeForManifest / touchedCollections', () => {
  it('uses replace-managed only when the repo claims managed scopes', () => {
    expect(modeForManifest({})).toBe('merge');
    expect(modeForManifest({ managedScopes: [] })).toBe('merge');
    expect(modeForManifest({ managedScopes: ['posts'] })).toBe('replace-managed');
  });
  it('lists collections with a change', () => {
    expect(touchedCollections(ADD_FIELD)).toEqual(['posts']);
    expect(touchedCollections(CLEAN)).toEqual([]);
  });
});

describe('overlayOnCurrent', () => {
  it('keeps undeclared properties of existing entries and declared keys win', () => {
    const out = overlayOnCurrent(
      { collections: [{ name: 'posts', label: 'Posts!' }], fields: [{ collection: 'posts', field: 'title', type: 'text', interface: 'input' }, { collection: 'posts', field: 'new', type: 'string', interface: 'input' }], relations: [] },
      {
        collections: [{ name: 'posts', label: 'Posts', icon: 'file' }],
        fields: [{ collection: 'posts', field: 'title', type: 'string', interface: 'input', note: 'from Studio' }],
        relations: [],
      } as never,
    );
    expect(out['collections']).toEqual([{ name: 'posts', label: 'Posts!', icon: 'file' }]);
    expect(out['fields']).toEqual([
      { collection: 'posts', field: 'title', type: 'text', interface: 'input', note: 'from Studio' },
      { collection: 'posts', field: 'new', type: 'string', interface: 'input' },
    ]);
  });
});

describe('planSchemaFromRepo', () => {
  it('returns found:false when the file is absent', async () => {
    const plan = await planSchemaFromRepo(fakeProvider({}), repo, new FakeImporter());
    expect(plan.found).toBe(false);
  });

  it('dry-runs in schema scope and flags destructive entries', async () => {
    const importer = new FakeImporter();
    importer.diff = DROP_FIELD;
    const plan = await planSchemaFromRepo(
      fakeProvider({ [GITOPS_SCHEMA_PATH]: manifestFile() }),
      repo,
      importer,
      'abc123',
    );
    expect(importer.dryRunCalls).toEqual([{ scope: 'schema' }]);
    expect(plan.valid).toBe(true);
    expect(plan.clean).toBe(false);
    expect(plan.destructive.map((e) => e.key)).toEqual(['fields:posts.body']);
    expect(plan.diffHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('GitOpsSchemaService', () => {
  let store: FakeStore;
  let importer: FakeImporter;
  let provenance: { commitSha: string; collection: string | null }[];
  let requesterCaps: string[] | null;
  let svc: GitOpsSchemaService;

  const plan = (file = manifestFile()) =>
    planSchemaFromRepo(fakeProvider({ [GITOPS_SCHEMA_PATH]: file }), repo, importer, 'sha1');

  beforeEach(() => {
    store = new FakeStore();
    importer = new FakeImporter();
    provenance = [];
    requesterCaps = ['admin'];
    svc = new GitOpsSchemaService({
      store,
      importer,
      recordProvenance: async (r) => {
        provenance.push(r);
      },
      requesterCapabilities: async () => requesterCaps,
      now: () => new Date('2026-12-19T00:00:00Z'),
    });
  });

  it('parks an additive change for approval and never applies on propose', async () => {
    const out = await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    expect(out).toEqual({ status: 'pending_approval', approvalId: 'ap_1', duplicate: false });
    expect(importer.applied).toEqual([]);
  });

  it('is a no-op for a clean diff', async () => {
    importer.diff = CLEAN;
    const out = await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    expect(out).toEqual({ status: 'clean' });
    expect(store.rows.size).toBe(0);
  });

  it('re-syncing the same content returns the pending approval', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    const again = await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    expect(again).toEqual({ status: 'pending_approval', approvalId: 'ap_1', duplicate: true });
    expect(store.rows.size).toBe(1);
  });

  it('a newer repo state supersedes the older pending approval', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    importer.diff = DROP_FIELD;
    const next = await svc.propose(await plan(manifestFile({ managedScopes: ['posts'] })), {
      integrationId: 'gi_1',
      commitSha: 'sha2',
      requestedBy,
    });
    expect(next).toMatchObject({ status: 'pending_approval', approvalId: 'ap_2' });
    expect(store.rows.get('ap_1')!.status).toBe('expired');
  });

  it('approving applies the field, writes provenance, and a re-sync is then a no-op', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    const view = await svc.decide('gi_1', 'ap_1', 'approved', human);
    expect(view.status).toBe('approved');
    expect(importer.applied).toEqual([{ mode: 'merge', scope: 'schema', allowDestructive: false }]);
    expect(provenance).toEqual([{ commitSha: 'sha1', prNumber: null, collection: 'posts' }]);
    expect(await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy })).toEqual({
      status: 'clean',
    });
  });

  it('a destructive diff needs confirmDestructive and is applied only with it', async () => {
    importer.diff = DROP_FIELD;
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    await expect(svc.decide('gi_1', 'ap_1', 'approved', human)).rejects.toMatchObject({
      code: 'DESTRUCTIVE_CONFIRMATION_REQUIRED',
    });
    expect(store.rows.get('ap_1')!.status).toBe('pending');
    expect(importer.applied).toEqual([]);
    await svc.decide('gi_1', 'ap_1', 'approved', human, { confirmDestructive: true });
    expect(importer.applied).toEqual([{ mode: 'merge', scope: 'schema', allowDestructive: true }]);
  });

  it('refuses API keys and agents as deciders', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    await expect(
      svc.decide('gi_1', 'ap_1', 'approved', { kind: 'api_key', capabilities: ['admin'] }),
    ).rejects.toMatchObject({ code: 'HUMAN_APPROVER_REQUIRED' });
  });

  it('refuses a session acting as another user, and accepts an external issuer session', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    const session = { type: 'user' as const, userId: 'u_admin' };
    const decide = (auth: Parameters<typeof approvalDeciderFromAuth>[0]) =>
      svc.decide('gi_1', 'ap_1', 'approved', { ...approvalDeciderFromAuth(auth), capabilities: ['admin'] });
    await expect(decide({ ...session, raw: { act: { sub: 'support' } } })).rejects.toMatchObject({
      code: 'HUMAN_APPROVER_REQUIRED',
    });
    expect((await decide({ ...session, externalIssuer: 'https://idp.invalid', raw: {} })).status).toBe('approved');
  });

  it('refuses a decider without schema:write', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    await expect(
      svc.decide('gi_1', 'ap_1', 'approved', { kind: 'human', userId: 'u2', capabilities: ['items:read'] }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('refuses when the requester was revoked', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    requesterCaps = null;
    await expect(svc.decide('gi_1', 'ap_1', 'approved', human)).rejects.toMatchObject({
      code: 'REQUESTER_REVOKED',
    });
    expect(importer.applied).toEqual([]);
  });

  it('fails PLAN_STALE when the site moved since the diff was shown', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    importer.diff = DROP_FIELD; // someone changed the schema in Studio meanwhile
    await expect(svc.decide('gi_1', 'ap_1', 'approved', human)).rejects.toMatchObject({ code: 'PLAN_STALE' });
    expect(store.rows.get('ap_1')!.status).toBe('failed');
    expect(importer.applied).toEqual([]);
  });

  it('an apply error marks the approval failed', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    importer.failApply = true;
    await expect(svc.decide('gi_1', 'ap_1', 'approved', human)).rejects.toBeInstanceOf(GitOpsSchemaError);
    expect(store.rows.get('ap_1')!.status).toBe('failed');
  });

  it('expired approvals cannot be applied', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    const late = new GitOpsSchemaService({
      store,
      importer,
      recordProvenance: async () => {},
      requesterCapabilities: async () => ['admin'],
      now: () => new Date('2027-01-19T00:00:00Z'),
    });
    await expect(late.decide('gi_1', 'ap_1', 'approved', human)).rejects.toMatchObject({ code: 'APPROVAL_EXPIRED' });
  });

  it('rejecting records the decision without applying, and cannot be decided twice', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    const view = await svc.decide('gi_1', 'ap_1', 'rejected', human, { reason: 'not yet' });
    expect(view.status).toBe('rejected');
    expect(importer.applied).toEqual([]);
    await expect(svc.decide('gi_1', 'ap_1', 'approved', human)).rejects.toMatchObject({
      code: 'APPROVAL_ALREADY_DECIDED',
    });
  });

  it('an approval of another integration is not found', async () => {
    await svc.propose(await plan(), { integrationId: 'gi_1', commitSha: 'sha1', requestedBy });
    await expect(svc.decide('gi_other', 'ap_1', 'approved', human)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});
