import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq } from 'drizzle-orm';
import { collections, fields, settings, sites, webhooks, type Database } from '@lumibase/database';
import { ENVIRONMENT_MARKER_KEY } from '../environments/isolation';
import { ConfigExportService } from '../config-export-service';
import { ConfigImportService } from '../config-import-service';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';

/**
 * DB-backed end-to-end test for Code-First Configuration apply (Req 4) and the
 * round-trip property (Req 6.1). Skips when DATABASE_URL is unset/unreachable —
 * same convention as admin-encryption-envelope.db.integration.test.ts.
 *
 * **Validates: Requirements 4.1, 4.2, 4.4, 4.6, 6.1**
 */

const SITE = 'site_config_import_it';

describe.skipIf(!hasDbIntegrationUrl)('ConfigImportService — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('config-import');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'Config Import IT' });
    const [coll] = await db
      .insert(collections)
      .values({ siteId: SITE, name: 'articles', label: 'Articles' })
      .returning({ id: collections.id });
    await db
      .insert(fields)
      .values([{ siteId: SITE, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' }]);
  });

  it('round-trip: export then import(dryRun, replace-all) is all-unchanged (Req 6.1)', async () => {
    const manifest = await new ConfigExportService({ db, siteId: SITE }).export();
    const result = await new ConfigImportService({ db, siteId: SITE }).dryRun(manifest, 'replace-all');
    expect(result.valid).toBe(true);
    expect(result.diff?.clean).toBe(true);
  });

  it('merge apply creates a new collection + field without deleting existing (Req 4.2, 4.6)', async () => {
    const service = new ConfigImportService({ db, siteId: SITE });
    const manifest = await new ConfigExportService({ db, siteId: SITE }).export();
    // Add a brand new collection + field; omit the existing `articles.title`
    // from fields to prove merge does NOT delete it.
    manifest.collections.push({ name: 'pages', label: 'Pages' });
    manifest.fields = [{ collection: 'pages', field: 'slug', type: 'string', interface: 'input' }];

    const result = await service.apply(manifest, 'merge');
    expect(result.valid).toBe(true);

    const after = await new ConfigExportService({ db, siteId: SITE }).export();
    const names = after.collections.map((c) => c.name).sort();
    expect(names).toContain('articles');
    expect(names).toContain('pages');
    // articles.title preserved (merge didn't delete it), pages.slug created.
    const fieldKeys = after.fields.map((f) => `${f.collection}.${f.field}`).sort();
    expect(fieldKeys).toContain('articles.title');
    expect(fieldKeys).toContain('pages.slug');
  });

  it('replace-all apply deletes resources absent from the manifest (Req 4.5)', async () => {
    const service = new ConfigImportService({ db, siteId: SITE });
    // Manifest with only `articles` (no title field) → replace-all drops the field.
    const result = await service.apply(
      {
        version: 'lumibase.config@v1',
        collections: [{ name: 'articles', label: 'Articles' }],
        fields: [],
        relations: [],
        webhooks: [],
        settings: [],
      },
      'replace-all',
      { allowDestructive: true },
    );
    expect(result.valid).toBe(true);
    const after = await new ConfigExportService({ db, siteId: SITE }).export();
    expect(after.fields.find((f) => f.field === 'title')).toBeUndefined();
  });

  // #853 security hardening: config import is a settings writer like any other.
  // It never writes or deletes a platform-owned key (the environment marker)
  // and never raises a platform limit, in any mode.
  const marker = async () =>
    (await db.select().from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, ENVIRONMENT_MARKER_KEY))))[0];
  const manifestWith = (extra: Array<{ key: string; value: unknown; scope?: string }>) => ({
    version: 'lumibase.config@v1',
    collections: [{ name: 'articles', label: 'Articles' }],
    fields: [{ collection: 'articles', field: 'title', type: 'string', interface: 'input' }],
    relations: [],
    webhooks: [],
    settings: extra,
  });

  it('replace-all never deletes the environment marker', async () => {
    await db.insert(settings).values({ siteId: SITE, key: ENVIRONMENT_MARKER_KEY, value: { originSiteId: 'site_origin', key: 'staging' }, scope: 'system' });
    const result = await new ConfigImportService({ db, siteId: SITE }).apply(manifestWith([]), 'replace-all', { allowDestructive: true });
    expect(result.valid).toBe(true);
    expect((await marker())?.value).toEqual({ originSiteId: 'site_origin', key: 'staging' });
  });

  it('never forges or rewrites the marker, nor raises a platform limit; ordinary settings still import', async () => {
    const service = new ConfigImportService({ db, siteId: SITE });
    const first = await service.apply(
      manifestWith([
        { key: ENVIRONMENT_MARKER_KEY, value: { originSiteId: 'forged' }, scope: 'site' },
        { key: 'environments.maxPerSite', value: { value: 100_000 }, scope: 'site' },
        { key: 'site.theme', value: { color: 'green' }, scope: 'site' },
      ]),
      'merge',
    );
    expect(first.valid).toBe(true);
    expect(first.warnings?.map((w) => [w.code, w.key])).toEqual([
      ['SETTING_RESERVED', ENVIRONMENT_MARKER_KEY],
      ['SETTING_LIMIT_EXCEEDS_PLATFORM', 'environments.maxPerSite'],
    ]);
    expect(await marker()).toBeUndefined();
    const keys = (await db.select({ key: settings.key }).from(settings).where(eq(settings.siteId, SITE))).map((r) => r.key);
    expect(keys).toContain('site.theme');
    expect(keys).not.toContain('environments.maxPerSite');

    await db.insert(settings).values({ siteId: SITE, key: ENVIRONMENT_MARKER_KEY, value: { originSiteId: 'site_origin' }, scope: 'system' });
    await service.apply(manifestWith([{ key: ENVIRONMENT_MARKER_KEY, value: { originSiteId: 'rewritten' }, scope: 'site' }, { key: 'site.theme', value: { color: 'green' }, scope: 'site' }]), 'merge');
    expect((await marker())?.value).toEqual({ originSiteId: 'site_origin' });
  });

  describe('schema scope + replace-managed (#348)', () => {
    it('schema scope never touches webhooks or settings, even in replace-managed', async () => {
      await db.insert(webhooks).values({ siteId: SITE, name: 'keep-me', url: 'https://hooks.example.test/a', actions: [], collections: [], headers: {}, status: 'active' });
      await db.insert(settings).values({ siteId: SITE, key: 'site.theme', value: { color: 'blue' }, scope: 'site' });
      const manifest = await new ConfigExportService({ db, siteId: SITE }).export({ scope: 'schema' });
      manifest.managedScopes = ['articles'];
      manifest.webhooks = [{ name: 'evil', url: 'https://evil.example.test', actions: ['create'], collections: [], headers: {}, status: 'active' }];
      manifest.fields.push({ collection: 'articles', field: 'subtitle', type: 'string', interface: 'input' });

      const service = new ConfigImportService({ db, siteId: SITE });
      const dry = await service.dryRun(manifest, 'replace-managed', { scope: 'schema' });
      expect(dry.valid).toBe(true);
      expect(dry.diff?.webhooks.entries).toEqual([]);
      expect(dry.diff?.settings.entries).toEqual([]);

      const res = await service.apply(manifest, 'replace-managed', { scope: 'schema' });
      expect(res.valid).toBe(true);
      const hooks = (await db.select({ name: webhooks.name }).from(webhooks).where(eq(webhooks.siteId, SITE))).map((r) => r.name);
      expect(hooks).toEqual(['keep-me']);
      const theme = await db.select().from(settings).where(and(eq(settings.siteId, SITE), eq(settings.key, 'site.theme')));
      expect(theme).toHaveLength(1);
      const names = (await db.select({ name: fields.name }).from(fields).where(eq(fields.siteId, SITE))).map((r) => r.name).sort();
      expect(names).toEqual(['subtitle', 'title']);
    });

    it('replace-managed deletes a managed collection the manifest dropped, only with allowDestructive', async () => {
      const manifest = await new ConfigExportService({ db, siteId: SITE }).export({ scope: 'schema' });
      manifest.collections = [];
      manifest.fields = [];
      manifest.managedScopes = ['articles'];
      const service = new ConfigImportService({ db, siteId: SITE });

      const blocked = await service.apply(manifest, 'replace-managed', { scope: 'schema' });
      expect(blocked.valid).toBe(false);
      expect(blocked.errors[0]?.code).toBe('DESTRUCTIVE_BLOCKED');
      expect(await db.select().from(collections).where(eq(collections.siteId, SITE))).toHaveLength(1);

      const res = await service.apply(manifest, 'replace-managed', { scope: 'schema', allowDestructive: true });
      expect(res.valid).toBe(true);
      expect(await db.select().from(collections).where(eq(collections.siteId, SITE))).toHaveLength(0);
    });
  });
});
