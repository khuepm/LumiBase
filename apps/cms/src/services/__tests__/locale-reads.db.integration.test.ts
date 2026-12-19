import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { collections, fields, items, relations, settings, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { itemServiceForSystem } from '../item-service-factory';
import type { ItemDetailMeta } from '../item-service';
import { LocaleRequestError, localeMetaOf, resolveLocaleRequest } from '../locale-resolution';

const SITE = 'site_lm6_reads_a';
const OTHER = 'site_lm6_reads_b';

/** `locale` / `fallback` on item reads (#1164 LM6). */
describe.skipIf(!hasDbIntegrationUrl)('locale resolution on reads — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('locale-reads');
  });
  const cleanup = () => db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });

  const language = (code: string, extra: Record<string, unknown> = {}) => ({ code, name: code, direction: 'ltr', enabled: true, fallback: [], ...extra });

  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE, name: 'LM6 A', defaultLanguage: 'en' },
      { organizationId: org, id: OTHER, name: 'LM6 B', defaultLanguage: 'en' },
    ]);
    await db.insert(settings).values({
      siteId: SITE,
      key: 'locales',
      value: {
        version: 1,
        languages: [language('en'), language('fr'), language('fr-CA', { fallback: ['fr'] }), language('vi'), language('ja', { enabled: false })],
        supported: ['en', 'fr', 'fr-CA', 'vi'],
      },
    });
    const [authors] = await db.insert(collections).values({ siteId: SITE, name: 'authors', label: 'Authors' }).returning({ id: collections.id });
    const [posts] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning({ id: collections.id });
    await db.insert(fields).values([
      { siteId: SITE, collectionId: authors!.id, name: 'bio', type: 'text', interface: 'input-multiline', translatable: true },
      { siteId: SITE, collectionId: posts!.id, name: 'title', type: 'string', interface: 'input', translatable: true },
      { siteId: SITE, collectionId: posts!.id, name: 'views', type: 'integer', interface: 'input' },
      { siteId: SITE, collectionId: posts!.id, name: 'author', type: 'string', interface: 'select-dropdown-m2o' },
    ]);
    await db.insert(relations).values({ siteId: SITE, manyCollection: 'posts', manyField: 'author', oneCollection: 'authors', type: 'm2o' });
    await db.insert(items).values([
      { siteId: SITE, id: 'lm6_author', collectionId: authors!.id, status: 'published', data: { bio: { en: 'Writer', fr: 'Écrivain' } } },
      { siteId: SITE, id: 'lm6_p1', collectionId: posts!.id, status: 'published', data: { title: { en: 'Banana', fr: 'Banane', 'fr-CA': 'Banane QC', vi: 'Chuối' }, views: 1, author: 'lm6_author' } },
      { siteId: SITE, id: 'lm6_p2', collectionId: posts!.id, status: 'published', data: { title: { en: 'Apple', fr: 'Pomme', vi: 'Táo' }, views: 2 } },
      { siteId: SITE, id: 'lm6_p3', collectionId: posts!.id, status: 'published', data: { title: { en: 'Cherry' }, views: 3 } },
    ]);
  });

  const svc = () => itemServiceForSystem({ db, siteId: SITE }, 'test-fixture' as never);
  const titles = (result: { data: unknown[] }) =>
    Object.fromEntries((result.data as Array<{ id: string; data: { title: unknown } }>).map((row) => [row.id, row.data.title]));

  it('resolves the chain from the registry and refuses what the site does not serve', async () => {
    expect((await resolveLocaleRequest(db, SITE, { locale: 'fr-ca' }))!.chain).toEqual(['fr-CA', 'fr', 'en']);
    expect((await resolveLocaleRequest(db, SITE, { locale: 'fr-CA', fallback: 'false' }))!.chain).toEqual(['fr-CA']);
    expect((await resolveLocaleRequest(db, SITE, { locale: 'fr-CA', fallback: 'vi,en' }))!.chain).toEqual(['fr-CA', 'vi', 'en']);
    expect(await resolveLocaleRequest(db, SITE, {})).toBeNull();
    for (const bad of [{ locale: 'de' }, { locale: 'ja' }, { locale: 'not a code' }, { locale: 'fr', fallback: 'de' }]) {
      await expect(resolveLocaleRequest(db, SITE, bad)).rejects.toMatchObject({ code: 'LOCALE_NOT_SUPPORTED', status: 400 });
    }
    await expect(resolveLocaleRequest(db, SITE, { fallback: 'false' })).rejects.toBeInstanceOf(LocaleRequestError);
    // The other site has no registry setting: only its default language is served.
    await expect(resolveLocaleRequest(db, OTHER, { locale: 'fr' })).rejects.toMatchObject({ code: 'LOCALE_NOT_SUPPORTED' });
    expect((await resolveLocaleRequest(db, OTHER, { locale: 'en' }))!.chain).toEqual(['en']);
  });

  it('without a locale the stored maps come back unchanged', async () => {
    const result = await svc().list('posts', { sort: ['views'] });
    expect(titles(result).lm6_p3).toEqual({ en: 'Cherry' });
  });

  it('with a locale each translatable field is one value, and meta names the fallbacks', async () => {
    const locale = await resolveLocaleRequest(db, SITE, { locale: 'fr-CA' });
    const result = await svc().list('posts', { sort: ['views'], locale });
    expect(titles(result)).toEqual({ lm6_p1: 'Banane QC', lm6_p2: 'Pomme', lm6_p3: 'Cherry' });
    expect(localeMetaOf(locale!)).toEqual({
      locale: 'fr-CA',
      fallback: ['fr', 'en'],
      fallbacks: { lm6_p2: { title: 'fr' }, lm6_p3: { title: 'en' } },
    });
  });

  it('fallback=false returns null for a missing language', async () => {
    const locale = await resolveLocaleRequest(db, SITE, { locale: 'vi', fallback: 'false' });
    const result = await svc().list('posts', { sort: ['views'], locale });
    expect(titles(result)).toEqual({ lm6_p1: 'Chuối', lm6_p2: 'Táo', lm6_p3: null });
    expect(localeMetaOf(locale!).fallbacks).toEqual({});
  });

  it('filter and sort on a translatable field use the requested language', async () => {
    const locale = await resolveLocaleRequest(db, SITE, { locale: 'fr' });
    const sorted = await svc().list('posts', { sort: ['title'], filter: { title: { _nnull: true } } as never, locale });
    // French order: Banane, Pomme. Cherry has no French value, so the filter drops it.
    expect((sorted.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['lm6_p1', 'lm6_p2']);
    const found = await svc().list('posts', { filter: { title: { _eq: 'Pomme' } } as never, locale: await resolveLocaleRequest(db, SITE, { locale: 'fr' }) });
    expect((found.data as Array<{ id: string }>).map((r) => r.id)).toEqual(['lm6_p2']);
    // The same text in another language does not match.
    const none = await svc().list('posts', { filter: { title: { _eq: 'Pomme' } } as never, locale: await resolveLocaleRequest(db, SITE, { locale: 'vi' }) });
    expect(none.data).toEqual([]);
  });

  it('detail and an expanded relation are flattened too', async () => {
    const locale = await resolveLocaleRequest(db, SITE, { locale: 'vi' });
    const meta: ItemDetailMeta = { locale };
    // A projected read returns the selected fields flat.
    const row = (await svc().detail('posts', 'lm6_p1', ['title', 'authors.bio'], undefined, meta)) as Record<string, unknown>;
    expect(row).toEqual({ title: 'Chuối', authors: { bio: 'Writer' } });
    expect(localeMetaOf(locale!).fallbacks).toEqual({ lm6_author: { bio: 'en' } });
  });

  it('a flattened read does not change what is stored', async () => {
    const locale = await resolveLocaleRequest(db, SITE, { locale: 'vi' });
    await svc().detail('posts', 'lm6_p1', undefined, undefined, { locale });
    const again = (await svc().detail('posts', 'lm6_p1')) as { data: Record<string, unknown> };
    expect(again.data.title).toEqual({ en: 'Banana', fr: 'Banane', 'fr-CA': 'Banane QC', vi: 'Chuối' });
  });
});
