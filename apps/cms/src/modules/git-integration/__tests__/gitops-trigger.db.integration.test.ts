import { sql, and, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  auditLog,
  collections,
  contentIntents,
  fields,
  gitIntegrations,
  sites,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { KillSwitchService } from '../../../services/kill-switch-service';
import { GitOpsApprovalStore, toGitOpsApprovalView } from '../gitops-schema';
import { RECONCILE_STATUS_CONTEXT, runMergeTrigger } from '../gitops-trigger';
import { FakeGitProvider } from './fake-git-provider';

/**
 * #350 acceptance against a real database, fake Git host: a verified push to
 * the default branch reconciles the YAML intents, parks the schema change as
 * an approval requested by the git-sync agent, posts a commit status and
 * audits with actor `system`; a redelivery of the same commit does nothing;
 * a frozen site is skipped with a pending status.
 */
const SITE = 'site_gitops_trigger_it';
const INTEGRATION = 'gi_gitops_trigger_it';

const INTENTS_YAML = `# reviewed in the PR
- name: fresh-posts
  collection: posts
  rules:
    - type: freshness
      maxAgeDays: 14
  schedule: "0 0 * * *"
`;
const SCHEMA_YAML = `version: lumibase.config@v1
collections:
  - name: posts
fields:
  - { collection: posts, field: title, type: string, interface: input }
  - { collection: posts, field: subtitle, type: string, interface: input }
relations: []
`;

describe.skipIf(!hasDbIntegrationUrl)('GitOps merge trigger — DB integration', () => {
  let db: Database;
  let git: FakeGitProvider;
  let cache: MemoryCacheProvider;

  const row = async () =>
    (await db.select().from(gitIntegrations).where(eq(gitIntegrations.id, INTEGRATION)))[0]!;

  const push = async (sha: string, ref = 'refs/heads/main') =>
    runMergeTrigger({
      db,
      cache,
      siteId: SITE,
      row: await row(),
      provider: 'github',
      event: 'push',
      payload: { ref, after: sha, repository: { full_name: 'acme/site', default_branch: 'main' } },
      resolveProvider: async () => git,
    });

  const audits = (event: string) =>
    db.select().from(auditLog).where(and(eq(auditLog.siteId, SITE), eq(auditLog.event, event)));

  beforeAll(async () => {
    db = await connectDbIntegration('gitops-trigger');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    git = new FakeGitProvider('main', {
      'lumibase/intents.yaml': INTENTS_YAML,
      'lumibase/schema.yaml': SCHEMA_YAML,
    });
    cache = new MemoryCacheProvider();
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'GitOps trigger',
    });
    await db.insert(gitIntegrations).values({
      id: INTEGRATION,
      siteId: SITE,
      provider: 'github',
      repoFullName: 'acme/site',
      displayName: 'acme/site',
      authMethod: 'pat',
      status: 'connected',
    });
    const [coll] = await db
      .insert(collections)
      .values({ siteId: SITE, name: 'posts' })
      .returning({ id: collections.id });
    await db.insert(fields).values({ siteId: SITE, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' });
  });

  it('push to main → intents reconciled, schema parked for approval, status + audit', async () => {
    const head = (await git.getBranchHead({ owner: 'acme', repo: 'site' }, 'main'))!;
    expect(await push(head)).toBe('ran');

    const intents = await db.select().from(contentIntents).where(eq(contentIntents.siteId, SITE));
    expect(intents.map((i) => i.name)).toEqual(['fresh-posts']);

    // Schema is never applied by the trigger — only proposed.
    const fieldNames = (await db.select().from(fields).where(eq(fields.siteId, SITE))).map((f) => f.name);
    expect(fieldNames).toEqual(['title']);
    const approvals = await new GitOpsApprovalStore({ db, siteId: SITE }).list(INTEGRATION, 'pending');
    expect(approvals).toHaveLength(1);
    const view = toGitOpsApprovalView(approvals[0]!);
    expect(view?.requestedBy).toEqual({ type: 'agent', id: 'git-sync' });
    expect(view?.path).toBe('lumibase/schema.yaml');

    expect(git.statuses).toEqual([
      expect.objectContaining({ sha: head, state: 'success', context: RECONCILE_STATUS_CONTEXT }),
    ]);
    expect(git.statuses[0]!.description).toMatch(/schema change awaiting approval/);
    // Read-only on the repository: no branch, commit or PR.
    expect(git.writes).toEqual(['status']);

    const [entry] = await audits('git_gitops_auto_synced');
    expect(entry!.metadata).toMatchObject({ commitSha: head, actor: 'system', integrationId: INTEGRATION });
  });

  it('a redelivery of the same commit reconciles nothing', async () => {
    const head = (await git.getBranchHead({ owner: 'acme', repo: 'site' }, 'main'))!;
    expect(await push(head)).toBe('ran');
    expect(await push(head)).toBe('duplicate');
    expect(git.statuses).toHaveLength(1);
    expect(await audits('git_gitops_auto_synced')).toHaveLength(1);
  });

  it('pushes to other branches and opted-out integrations are ignored', async () => {
    const head = (await git.getBranchHead({ owner: 'acme', repo: 'site' }, 'main'))!;
    expect(await push(head, 'refs/heads/feature')).toBeNull();
    await db.update(gitIntegrations).set({ syncConfig: { autoSync: false } }).where(eq(gitIntegrations.id, INTEGRATION));
    expect(await push(head)).toBeNull();
    expect(git.statuses).toHaveLength(0);
  });

  it('a frozen site is skipped with a pending status, nothing applied', async () => {
    await new KillSwitchService({ db, siteId: SITE }).freeze('site', { reason: 'test' });
    const head = (await git.getBranchHead({ owner: 'acme', repo: 'site' }, 'main'))!;
    expect(await push(head)).toBe('ran');
    expect(await db.select().from(contentIntents).where(eq(contentIntents.siteId, SITE))).toHaveLength(0);
    expect(git.statuses[0]).toMatchObject({ state: 'pending' });
    expect(git.statuses[0]!.description).toMatch(/frozen/);
    expect(await audits('git_gitops_auto_sync_skipped')).toHaveLength(1);
  });
});
