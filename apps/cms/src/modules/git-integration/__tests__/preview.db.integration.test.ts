import { sql, and, eq, like } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  collections,
  gitIntegrations,
  gitPreviewEnvs,
  gitPullRequests,
  items,
  pages,
  sites,
  type Database,
} from '@lumibase/database';
import type { RuntimeContext } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import {
  PREVIEW_TTL_MS,
  PreviewEnvManager,
  ephemeralSiteId,
  previewCommitStatus,
  previewPolicyFrom,
  sweepPreviews,
  type PreviewPolicy,
} from '../preview';

/**
 * #352 against a real database: lifecycle (create → update → teardown),
 * per-site quota, failure rollback, seed strategies, isolation from the base
 * site, and the scheduled sweep (expiry, missed close, orphan sites).
 */
const SITE = 'site_preview_it';
const INTEGRATION = 'gi_preview_it';
const T0 = new Date('2026-12-19T00:00:00Z');

describe.skipIf(!hasDbIntegrationUrl)('PR preview environments — DB integration', () => {
  let db: Database;
  let postsId: string;

  const manager = (policy: Partial<PreviewPolicy> = {}, now = T0, scopedDb?: (id: string) => Database) =>
    new PreviewEnvManager({
      db,
      scopedDb,
      runtime: {} as RuntimeContext,
      siteId: SITE,
      integrationId: INTEGRATION,
      publicBaseUrl: 'https://cms.example.test',
      isDev: false,
      policy: { ...previewPolicyFrom(undefined), ...policy },
      now: () => now,
    });

  const pr = async (number: number, state = 'open') => {
    const id = `pr_preview_it_${number}`;
    await db
      .insert(gitPullRequests)
      .values({ id, siteId: SITE, integrationId: INTEGRATION, number, title: `PR ${number}`, state, headSha: `sha${number}` })
      .onConflictDoUpdate({ target: gitPullRequests.id, set: { state } });
    return { prId: id, number, state };
  };
  const envOf = async (prId: string) =>
    (await db.select().from(gitPreviewEnvs).where(eq(gitPreviewEnvs.prId, prId)))[0];
  const siteExists = async (id: string) => (await db.select().from(sites).where(eq(sites.id, id))).length === 1;
  const itemsOf = (siteId: string) => db.select().from(items).where(eq(items.siteId, siteId));

  const cleanup = async () => {
    await db.delete(sites).where(like(sites.id, `${SITE}%`)).catch(() => undefined);
  };

  beforeAll(async () => {
    db = await connectDbIntegration('git-preview');
  });
  afterAll(async () => {
    if (db) await cleanup();
  });

  beforeEach(async () => {
    await cleanup();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: 'Preview base',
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
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning({ id: collections.id });
    postsId = coll!.id;
    for (let i = 0; i < 4; i++) {
      await db.insert(items).values({
        siteId: SITE,
        collectionId: postsId,
        data: { title: `post ${i}` },
        updatedAt: new Date(T0.getTime() + i * 1000),
      });
    }
    await db.insert(pages).values({ siteId: SITE, slug: 'home', title: 'Home' });
  });

  it('create → update keeps the hard expiry → teardown removes the site', async () => {
    const p = await pr(1);
    const first = await manager().ensureForPullRequest(p);
    expect(first).toMatchObject({ status: 'ready', ephemeralSiteId: ephemeralSiteId(SITE, 1) });
    expect(await itemsOf(ephemeralSiteId(SITE, 1))).toHaveLength(4);
    const env = (await envOf(p.prId))!;
    expect(env.expiresAt!.getTime()).toBe(T0.getTime() + PREVIEW_TTL_MS);

    // A push a day later re-seeds but does not extend the lifetime.
    await db.insert(items).values({ siteId: SITE, collectionId: postsId, data: { title: 'new' } });
    await manager({}, new Date(T0.getTime() + 86_400_000)).ensureForPullRequest(p);
    expect(await itemsOf(ephemeralSiteId(SITE, 1))).toHaveLength(5);
    expect((await envOf(p.prId))!.expiresAt!.getTime()).toBe(T0.getTime() + PREVIEW_TTL_MS);

    await manager().destroy(p.prId);
    expect(await siteExists(ephemeralSiteId(SITE, 1))).toBe(false);
    expect((await envOf(p.prId))!.status).toBe('destroyed');
    expect(await itemsOf(SITE)).toHaveLength(5);
  });

  it('a preview is isolated from its base site', async () => {
    const p = await pr(2);
    await manager().ensureForPullRequest(p);
    const preview = ephemeralSiteId(SITE, 2);
    const baseIds = new Set((await itemsOf(SITE)).map((i) => i.id));
    const previewRows = await itemsOf(preview);
    expect(previewRows.every((i) => !baseIds.has(i.id))).toBe(true);
    // Writes to the preview never reach the base site.
    await db.update(items).set({ data: { title: 'edited in preview' } }).where(eq(items.siteId, preview));
    await db.delete(items).where(and(eq(items.siteId, preview), eq(items.id, previewRows[0]!.id)));
    const base = await itemsOf(SITE);
    expect(base).toHaveLength(4);
    expect(base.every((i) => (i.data as { title: string }).title.startsWith('post '))).toBe(true);
    // And its collections are its own rows.
    const previewCols = await db.select().from(collections).where(eq(collections.siteId, preview));
    expect(previewCols.map((c) => c.id)).not.toContain(postsId);
  });

  it('enforces the per-site concurrency quota', async () => {
    const m = manager({ maxConcurrent: 2 });
    expect((await m.ensureForPullRequest(await pr(1))).status).toBe('ready');
    expect((await m.ensureForPullRequest(await pr(2))).status).toBe('ready');
    const third = await m.ensureForPullRequest(await pr(3));
    expect(third).toEqual({ status: 'quota_exceeded', limit: 2 });
    expect(await siteExists(ephemeralSiteId(SITE, 3))).toBe(false);
    expect(previewCommitStatus(third).state).toBe('failure');
    // Updating an existing preview is not blocked by the quota.
    expect((await m.ensureForPullRequest(await pr(1))).status).toBe('ready');
    // Closing one frees a slot.
    await m.destroy('pr_preview_it_2');
    expect((await m.ensureForPullRequest(await pr(3))).status).toBe('ready');
  });

  it('a provisioning failure leaves no half-built site and marks the row error', async () => {
    const p = await pr(4);
    const preview = ephemeralSiteId(SITE, 4);
    // Pages fail to copy after the site row and items already exist.
    const broken = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === 'insert') {
          return (table: unknown) =>
            table === pages
              ? { values: async () => Promise.reject(new Error('boom')) }
              : (target.insert as (t: unknown) => unknown)(table);
        }
        return Reflect.get(target, prop, receiver);
      },
    }) as Database;
    await expect(manager({}, T0, (id) => (id === preview ? broken : db)).ensureForPullRequest(p)).rejects.toThrow('boom');
    expect(await siteExists(preview)).toBe(false);
    expect(await itemsOf(preview)).toHaveLength(0);
    expect((await envOf(p.prId))!.status).toBe('error');
    expect(previewCommitStatus({ status: 'error' })).toMatchObject({ state: 'failure', context: 'lumibase/preview' });
  });

  it('seed strategies: schema has no content, subset keeps the newest N per collection', async () => {
    await manager({ seed: 'schema' }).ensureForPullRequest(await pr(5));
    expect(await itemsOf(ephemeralSiteId(SITE, 5))).toHaveLength(0);
    expect(await db.select().from(pages).where(eq(pages.siteId, ephemeralSiteId(SITE, 5)))).toHaveLength(0);
    expect(await db.select().from(collections).where(eq(collections.siteId, ephemeralSiteId(SITE, 5)))).toHaveLength(1);

    await manager({ seed: 'subset', seedLimit: 2 }).ensureForPullRequest(await pr(6));
    const titles = (await itemsOf(ephemeralSiteId(SITE, 6))).map((i) => (i.data as { title: string }).title).sort();
    expect(titles).toEqual(['post 2', 'post 3']);
  });

  it('the sweep destroys expired and closed-PR previews and deletes orphan sites only', async () => {
    const m = manager();
    await m.ensureForPullRequest(await pr(7));
    await m.ensureForPullRequest(await pr(8));
    await m.ensureForPullRequest(await pr(9));
    // PR 8 was closed but the webhook was missed.
    await pr(8, 'closed');
    // PR 9's teardown failed half way: row says destroyed, site still there.
    await db.update(gitPreviewEnvs).set({ status: 'destroyed' }).where(eq(gitPreviewEnvs.prId, 'pr_preview_it_9'));
    // A site that only looks like a preview has no lifecycle row: kept.
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: `${SITE}_lookalike__pr-1`,
      name: 'not a preview',
    });

    // Out-of-scope pass touches nothing.
    expect(await sweepPreviews({ db, scope: { exclude: [SITE] }, now: () => T0 })).toEqual({ expired: 0, closed: 0, orphans: 0 });

    expect(await sweepPreviews({ db, scope: { include: [SITE] }, now: () => T0 })).toEqual({ expired: 0, closed: 1, orphans: 1 });
    expect(await siteExists(ephemeralSiteId(SITE, 7))).toBe(true);
    const later = new Date(T0.getTime() + PREVIEW_TTL_MS + 1000);
    expect(await sweepPreviews({ db, scope: { include: [SITE] }, now: () => later })).toEqual({ expired: 1, closed: 0, orphans: 0 });
    for (const n of [7, 8, 9]) expect(await siteExists(ephemeralSiteId(SITE, n))).toBe(false);
    expect(await siteExists(`${SITE}_lookalike__pr-1`)).toBe(true);
    expect(await itemsOf(SITE)).toHaveLength(4);
  });
});
