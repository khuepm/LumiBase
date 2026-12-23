import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { collections, fields, settings, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { itemServiceForSystem } from '../item-service-factory';

const SITE = 'site_qa8_merge_a';
const OTHER = 'site_qa8_merge_b';

/** A PATCH with a partial language map keeps the other languages (QA 2026-12-19 finding 8). */
describe.skipIf(!hasDbIntegrationUrl)('translatable PATCH merge — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('translatable-patch-merge');
  });
  const cleanup = () => db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE, name: 'LM5 A', defaultLanguage: 'en' },
      { organizationId: org, id: OTHER, name: 'LM5 B', defaultLanguage: 'en' },
    ]);
    for (const siteId of [SITE, OTHER]) {
      await db.insert(settings).values({
        siteId,
        key: 'locales',
        value: {
          version: 1,
          languages: [
            { code: 'en', name: 'English', direction: 'ltr', enabled: true, fallback: [] },
            { code: 'vi', name: 'Vietnamese', direction: 'ltr', enabled: true, fallback: [] },
            { code: 'ja', name: 'Japanese', direction: 'ltr', enabled: false, fallback: [] },
          ],
          supported: ['en', 'vi'],
        },
      });
      const [coll] = await db.insert(collections).values({ siteId, name: 'pages', label: 'Pages' }).returning({ id: collections.id });
      await db.insert(fields).values([
        { siteId, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input', translatable: true, required: true },
        { siteId, collectionId: coll!.id, name: 'slug', type: 'string', interface: 'input', translatable: true, unique: true },
        { siteId, collectionId: coll!.id, name: 'code', type: 'string', interface: 'input', unique: true },
      ]);
    }
  });

  const svc = (siteId = SITE) => itemServiceForSystem({ db, siteId }, 'test-fixture' as never);
  type Row = { id: string; data: Record<string, unknown> };
  const read = async (id: string) => ((await svc().detail('pages', id)) as Row).data;

  it('a partial language map updates only the languages it names', async () => {
    const item = (await svc().create('pages', { data: { title: { en: 'Hello', vi: 'Xin chào' }, code: 'A' } })) as Row;
    await svc().patch('pages', item.id, { data: { title: { en: 'Hello again' } } });
    expect((await read(item.id)).title).toEqual({ en: 'Hello again', vi: 'Xin chào' });
  });

  it('null for one language removes that language only', async () => {
    const item = (await svc().create('pages', { data: { title: { en: 'Hello', vi: 'Xin chào' } } })) as Row;
    await svc().patch('pages', item.id, { data: { title: { vi: null } } });
    expect((await read(item.id)).title).toEqual({ en: 'Hello' });
  });

  it('PUT and a whole-field null still replace the map', async () => {
    const item = (await svc().create('pages', { data: { title: { en: 'Hello', vi: 'Xin chào' }, slug: { en: 'hi', vi: 'chao' } } })) as Row;
    await svc().replace('pages', item.id, { data: { title: { en: 'Only English' } } });
    expect((await read(item.id)).title).toEqual({ en: 'Only English' });
    await svc().patch('pages', item.id, { data: { slug: null } });
    expect((await read(item.id)).slug ?? null).toBeNull();
  });
});
