import { sql, eq } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { collections, gitIntegrations, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { AUTONOMY_LEVELS, AutonomyService } from '../../../services/autonomy-service';
import { autoExportForSite } from '../auto-export';
import { GIT_PR_CAPABILITY, GIT_SYNC_ROLE, ensureGitSyncAutonomyBaseline } from '../autonomy';
import { FakeGitProvider } from './fake-git-provider';

/** #349 opt-in auto-export: gated by sync_config.autoExport and git-sync's git:pr grant. */
const SITE = 'site_gitops_autoexport_it';
const OTHER = 'site_gitops_autoexport_it_b';

describe.skipIf(!hasDbIntegrationUrl)('GitOps auto-export — DB integration', () => {
  let db: Database;
  let git: FakeGitProvider;

  const run = (siteId = SITE) =>
    autoExportForSite({
      db,
      cache: new MemoryCacheProvider(),
      siteId,
      encryptionKey: 'k'.repeat(32),
      resolveProvider: async () => git,
    });

  const setAutoExport = (on: boolean) =>
    db.update(gitIntegrations).set({ syncConfig: { autoExport: on } }).where(eq(gitIntegrations.siteId, SITE));

  beforeAll(async () => {
    db = await connectDbIntegration('gitops-auto-export');
  });
  afterAll(async () => {
    if (db) for (const id of [SITE, OTHER]) await db.delete(sites).where(eq(sites.id, id)).catch(() => undefined);
  });

  beforeEach(async () => {
    git = new FakeGitProvider();
    for (const id of [SITE, OTHER]) {
      await db.delete(sites).where(eq(sites.id, id));
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
        id,
        name: id,
      });
      await db.insert(gitIntegrations).values({
        id: `gi_${id}`,
        siteId: id,
        provider: 'github',
        repoFullName: 'acme/site',
        displayName: 'acme/site',
        authMethod: 'pat',
        status: 'connected',
      });
    }
    await db.insert(collections).values({ siteId: SITE, name: 'posts' });
  });

  it('does nothing unless the integration opts in', async () => {
    await ensureGitSyncAutonomyBaseline(db, SITE);
    expect(await run()).toBe(0);
    expect(git.prs).toHaveLength(0);
  });

  it('does nothing when git-sync holds git:pr below L1', async () => {
    await setAutoExport(true);
    expect(await run()).toBe(0); // no grant at all
    await new AutonomyService({ db, siteId: SITE }).setGrant(GIT_SYNC_ROLE, GIT_PR_CAPABILITY, AUTONOMY_LEVELS.SHADOW);
    expect(await run()).toBe(0);
    expect(git.prs).toHaveLength(0);
  });

  it('opens a draft PR at L1, then updates it rather than opening another', async () => {
    await setAutoExport(true);
    await ensureGitSyncAutonomyBaseline(db, SITE);
    expect(await run()).toBe(1);
    expect(git.prs).toHaveLength(1);
    expect(git.prs[0]!.draft).toBe(true);
    expect(git.writes.includes('commit:main')).toBe(false);

    await db.insert(collections).values({ siteId: SITE, name: 'pages' });
    expect(await run()).toBe(1);
    expect(git.prs).toHaveLength(1);
    expect(git.writes.filter((w) => w.startsWith('commit:lumibase/sync-'))).toHaveLength(2);
  });

  it('never exports for another site', async () => {
    await setAutoExport(true);
    await ensureGitSyncAutonomyBaseline(db, SITE);
    expect(await run(OTHER)).toBe(0);
  });
});
