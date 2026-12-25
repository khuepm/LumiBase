import { sql, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  collections,
  contentIntents,
  fields,
  gitIntegrations,
  sites,
  type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { GITOPS_SCHEMA_PATH } from '../constants';
import { syncFromRepo } from '../gitops';
import { runGitOpsExport } from '../gitops-export-runner';
import { gitopsSchemaImporter, planSchemaFromRepo } from '../gitops-schema';
import { FakeGitProvider } from './fake-git-provider';

/**
 * #349 acceptance against a real database, fake Git host: a field added in
 * Studio opens a PR containing exactly that change; merging it and syncing
 * again is a no-op (schema clean, intents unchanged).
 */
const SITE = 'site_gitops_roundtrip_it';
const INTEGRATION = 'gi_gitops_roundtrip_it';
const repo = { owner: 'acme', repo: 'site' };

describe.skipIf(!hasDbIntegrationUrl)('GitOps write-back round trip — DB integration', () => {
  let db: Database;
  let postsId: string;

  const integrationRow = async () =>
    (await db.select().from(gitIntegrations).where(eq(gitIntegrations.id, INTEGRATION)))[0]!;

  beforeAll(async () => {
    db = await connectDbIntegration('gitops-roundtrip');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'GitOps round trip',
    });
    await db.insert(gitIntegrations).values({
      id: INTEGRATION,
      siteId: SITE,
      provider: 'github',
      repoFullName: 'acme/site',
      displayName: 'acme/site',
      authMethod: 'pat',
    });
    const [coll] = await db
      .insert(collections)
      .values({ siteId: SITE, name: 'posts', label: 'Bài viết' })
      .returning({ id: collections.id });
    postsId = coll!.id;
    await db.insert(fields).values({ siteId: SITE, collectionId: postsId, name: 'title', type: 'string', interface: 'input' });
    await db.insert(contentIntents).values({
      siteId: SITE,
      name: 'fresh-posts',
      collection: 'posts',
      rules: [{ type: 'freshness', maxAgeDays: 30 }],
      schedule: '0 0 * * *',
      budget: {},
      autonomyCap: 2,
    });
  });

  it('Studio change → PR with exactly that change → merge → sync is a no-op', async () => {
    const git = new FakeGitProvider();

    // Initial export seeds the repo.
    const first = await runGitOpsExport({ db, siteId: SITE, row: await integrationRow(), provider: git, triggeredBy: 'test', now: new Date('2026-12-19T01:00:00Z') });
    expect(first.status).toBe('opened');
    git.merge((first as { prNumber: number }).prNumber);

    // Nothing changed → nothing to export.
    const idle = await runGitOpsExport({ db, siteId: SITE, row: await integrationRow(), provider: git, triggeredBy: 'test' });
    expect(idle.status).toBe('no_changes');

    // A field is added in Studio.
    await db.insert(fields).values({ siteId: SITE, collectionId: postsId, name: 'subtitle', type: 'string', interface: 'input' });
    const second = await runGitOpsExport({ db, siteId: SITE, row: await integrationRow(), provider: git, triggeredBy: 'test', now: new Date('2026-12-19T02:00:00Z') });
    expect(second.status).toBe('opened');
    const opened = second as Exclude<typeof second, { status: 'no_changes' }>;
    expect(opened.files).toEqual([{ path: GITOPS_SCHEMA_PATH, change: 'updated' }]);
    const before = await git.getFileContents(repo, GITOPS_SCHEMA_PATH, 'main');
    const after = await git.getFileContents(repo, GITOPS_SCHEMA_PATH, opened.branch);
    expect(before).not.toContain('"subtitle"');
    expect(after).toContain('"subtitle"');
    expect(after).toContain('Bài viết');
    git.merge(opened.prNumber);

    // Syncing the merged repo back changes nothing.
    const plan = await planSchemaFromRepo(git, repo, gitopsSchemaImporter(db, SITE));
    expect(plan.errors).toEqual([]);
    expect(plan.clean).toBe(true);
    const sync = await syncFromRepo(git, repo, { db, siteId: SITE, integrationId: INTEGRATION });
    expect(sync.errors).toEqual([]);
    expect(sync.applied).toEqual([{ name: 'fresh-posts', action: 'unchanged' }]);
  });
});
