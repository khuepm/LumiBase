import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { collections, fields, items, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { SchemaService, SchemaServiceError } from '../schema-service';

const SITE = 'site_lm4_conv_a';
const OTHER = 'site_lm4_conv_b';

describe.skipIf(!hasDbIntegrationUrl)('translatable flag — conversion (DB integration, #1164 LM4)', () => {
  let db: Database;
  let svc: SchemaService;
  let postsId = '';

  beforeAll(async () => {
    db = await connectDbIntegration('translatable-conversion');
  });
  const cleanup = () => db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE, name: 'LM4 A', defaultLanguage: 'vi' },
      { organizationId: org, id: OTHER, name: 'LM4 B', defaultLanguage: 'en' },
    ]);
    svc = new SchemaService({ db, siteId: SITE });
    for (const siteId of [SITE, OTHER]) {
      const [coll] = await db.insert(collections).values({ siteId, name: 'posts', label: 'Posts' }).returning({ id: collections.id });
      if (siteId === SITE) postsId = coll!.id;
      await db.insert(fields).values([
        { siteId, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' },
        { siteId, collectionId: coll!.id, name: 'body', type: 'richtext', interface: 'richtext' },
        { siteId, collectionId: coll!.id, name: 'views', type: 'integer', interface: 'input' },
        { siteId, collectionId: coll!.id, name: 'secret', type: 'string', interface: 'input', encrypted: true },
        { siteId, collectionId: coll!.id, name: 'headline', type: 'json', interface: 'translatable-text', translatable: true },
      ]);
      await db.insert(items).values([
        { siteId, collectionId: coll!.id, status: 'published', data: { title: 'Xin chào', body: { type: 'doc', version: 1, content: [] }, headline: { vi: 'Tin', en: 'News' } } },
        { siteId, collectionId: coll!.id, status: 'draft', data: { title: null, headline: { en: 'Only English' } } },
        { siteId, collectionId: coll!.id, status: 'draft', data: { views: 3 } },
        { siteId, collectionId: coll!.id, status: 'archived', deletedAt: new Date(), data: { title: 'Đã xoá' } },
      ]);
    }
  });

  const dataOf = async (siteId: string) =>
    (await db.select({ data: items.data }).from(items).where(eq(items.siteId, siteId)).orderBy(items.createdAt, items.id)).map(
      (row) => row.data as Record<string, unknown>,
    );
  const titles = async (siteId: string) => (await dataOf(siteId)).map((d) => d.title).filter((v) => v !== undefined);
  const fieldRow = async (name: string) =>
    (await db.select().from(fields).where(and(eq(fields.siteId, SITE), eq(fields.collectionId, postsId), eq(fields.name, name))))[0]!;
  const sorted = (values: unknown[]) => values.map((v) => JSON.stringify(v)).sort();

  it('previews without writing', async () => {
    const before = await dataOf(SITE);
    const report = await svc.previewTranslatableChange('posts', { enable: ['title', 'body', 'views', 'secret', 'headline'] });
    expect(report.defaultLanguage).toBe('vi');
    const byField = Object.fromEntries(report.fields.map((f) => [f.field, f]));
    // Two non-null titles: one live, one soft-deleted. The explicit null is left alone.
    expect(byField.title).toMatchObject({ action: 'enable', changed: true, items: 2, refusal: null });
    expect(byField.body).toMatchObject({ changed: true, items: 1 });
    expect(byField.views).toMatchObject({ changed: false, items: 0 });
    expect(byField.views!.refusal?.code).toBe('TRANSLATABLE_TYPE_UNSUPPORTED');
    expect(byField.secret!.refusal?.code).toBe('TRANSLATABLE_ENCRYPTED');
    // Already translatable: nothing to do.
    expect(byField.headline).toMatchObject({ changed: false, items: 0, refusal: null });
    expect(await dataOf(SITE)).toEqual(before);
    expect((await fieldRow('title')).translatable).toBe(false);
  });

  it('enabling wraps each value under the default language; disabling restores it (round trip)', async () => {
    const before = await dataOf(SITE);
    await svc.applyTranslatableChange('posts', { enable: ['title', 'body'] });

    expect((await fieldRow('title')).translatable).toBe(true);
    expect((await fieldRow('title')).type).toBe('string');
    expect(sorted(await titles(SITE))).toEqual(sorted([{ vi: 'Xin chào' }, null, { vi: 'Đã xoá' }]));
    const wrapped = (await dataOf(SITE)).find((d) => d.body !== undefined)!;
    expect(wrapped.body).toEqual({ vi: { type: 'doc', version: 1, content: [] } });
    expect((await svc.getCompiled('posts'))!.fields.find((f) => f.name === 'title')!.translatable).toBe(true);

    // The other site has the same collection and is untouched.
    expect(sorted(await titles(OTHER))).toEqual(sorted(['Xin chào', null, 'Đã xoá']));

    const back = await svc.applyTranslatableChange('posts', { disable: ['title', 'body'] });
    expect(back.fields.find((f) => f.field === 'title')).toMatchObject({ action: 'disable', items: 2, losingTranslations: 0 });
    expect((await fieldRow('title')).translatable).toBe(false);
    expect(sorted(await dataOf(SITE))).toEqual(sorted(before));
  });

  it('disabling keeps the default language and reports what is dropped', async () => {
    const preview = await svc.previewTranslatableChange('posts', { disable: ['headline'] });
    // Both items hold an English value, which is not the default language (vi).
    expect(preview.fields[0]).toMatchObject({ field: 'headline', action: 'disable', changed: true, items: 2, losingTranslations: 2 });

    await svc.applyTranslatableChange('posts', { disable: ['headline'] });
    const row = await fieldRow('headline');
    // A translatable-text field cannot stay on that interface once it holds one string.
    expect(row).toMatchObject({ translatable: false, interface: 'input', type: 'string' });
    const headlines = (await dataOf(SITE)).map((d) => d.headline).filter((v) => v !== undefined);
    expect(sorted(headlines)).toEqual(sorted(['Tin', null]));
  });

  it('refuses the whole change when one field cannot be translatable', async () => {
    await expect(svc.applyTranslatableChange('posts', { enable: ['title', 'views'] })).rejects.toMatchObject({
      code: 'TRANSLATABLE_TYPE_UNSUPPORTED',
      status: 400,
    });
    expect((await fieldRow('title')).translatable).toBe(false);
    expect(sorted(await titles(SITE))).toEqual(sorted(['Xin chào', null, 'Đã xoá']));
  });

  it('refuses unknown fields and a field listed twice', async () => {
    await expect(svc.previewTranslatableChange('posts', { enable: ['nope'] })).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(svc.previewTranslatableChange('posts', { enable: ['title'], disable: ['title'] })).rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(svc.previewTranslatableChange('missing', { enable: ['title'] })).rejects.toBeInstanceOf(SchemaServiceError);
  });

  it('a field update that flips the flag converts the data too', async () => {
    await svc.upsertField('posts', { name: 'title', type: 'string', interface: 'input', translatable: true });
    expect(sorted(await titles(SITE))).toEqual(sorted([{ vi: 'Xin chào' }, null, { vi: 'Đã xoá' }]));
    // An update that does not mention the flag leaves it, and the data, alone.
    await svc.upsertField('posts', { name: 'title', type: 'string', interface: 'input', label: 'Title' });
    expect((await fieldRow('title')).translatable).toBe(true);
    expect(sorted(await titles(SITE))).toEqual(sorted([{ vi: 'Xin chào' }, null, { vi: 'Đã xoá' }]));
  });

  it('a new translatable-text field is flagged without being asked; a bad type is refused at creation', async () => {
    await svc.createField('posts', { name: 'summary', type: 'json', interface: 'translatable-text' });
    expect((await fieldRow('summary')).translatable).toBe(true);
    await expect(svc.createField('posts', { name: 'price', type: 'decimal', interface: 'input', translatable: true })).rejects.toMatchObject({
      code: 'TRANSLATABLE_TYPE_UNSUPPORTED',
    });
    await expect(
      svc.createField('posts', { name: 'ssn', type: 'string', interface: 'input', translatable: true, encrypted: true }),
    ).rejects.toMatchObject({ code: 'TRANSLATABLE_ENCRYPTED' });
  });

  it('a rename does not flip the flag', async () => {
    await expect(
      svc.upsertField('posts', { name: 'heading', renameFrom: 'title', type: 'string', interface: 'input', translatable: true, confirmRiskyChange: true }),
    ).rejects.toMatchObject({ code: 'TRANSLATABLE_CHANGE_WITH_RENAME' });
    expect((await fieldRow('title')).translatable).toBe(false);
  });
});
