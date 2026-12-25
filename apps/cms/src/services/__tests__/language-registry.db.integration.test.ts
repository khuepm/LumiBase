import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { collections, fields, items, settings, sites, translations, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import {
  LanguageRegistryError,
  addLanguage,
  ensureLanguage,
  languageCompleteness,
  languageUsage,
  readLanguageRegistry,
  removeLanguage,
  reorderLanguages,
  setDefaultLanguage,
  siteLanguageCodes,
  updateLanguage,
} from '../language-registry';

/** Language registry (#1164, LM2) against real PostgreSQL, with two sites. */

const SITE = 'site_langreg_a';
const OTHER = 'site_langreg_b';

describe.skipIf(!hasDbIntegrationUrl)('language registry — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('language-registry');
  });
  const cleanup = () => db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });
  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE, name: 'Langreg A', defaultLanguage: 'en' },
      { organizationId: org, id: OTHER, name: 'Langreg B', defaultLanguage: 'vi' },
    ]);
  });

  const code = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (err) {
      if (err instanceof LanguageRegistryError) return err.code;
      throw err;
    }
    return 'no error';
  };
  const stored = async (siteId: string) =>
    (await db.select({ value: settings.value }).from(settings).where(and(eq(settings.siteId, siteId), eq(settings.key, 'locales'))))[0]
      ?.value as { supported?: string[]; languages?: unknown[]; version?: number } | undefined;

  it('a site with no setting has its default language alone', async () => {
    expect(await siteLanguageCodes(db, SITE)).toEqual(['en']);
    expect((await readLanguageRegistry(db, OTHER)).defaultLanguage).toBe('vi');
    expect(await stored(SITE)).toBeUndefined();
  });

  it('adds, canonicalizes and stores the registry shape with a derived `supported`', async () => {
    const view = await addLanguage(db, SITE, { code: 'pt-BR' });
    expect(view.languages.map((l) => l.code)).toEqual(['en', 'pt-BR']);
    await addLanguage(db, SITE, { code: 'ar', enabled: false });
    const value = await stored(SITE);
    expect(value?.version).toBe(1);
    expect(value?.supported).toEqual(['en', 'pt-BR']);
    expect((await readLanguageRegistry(db, SITE)).languages[2]).toMatchObject({ code: 'ar', direction: 'rtl', enabled: false });
    expect(await siteLanguageCodes(db, SITE, { enabledOnly: true })).toEqual(['en', 'pt-BR']);
    expect(await code(() => addLanguage(db, SITE, { code: 'pt-BR' }))).toBe('LANGUAGE_DUPLICATE');
  });

  it('does not leak between sites', async () => {
    await addLanguage(db, SITE, { code: 'fr' });
    expect(await siteLanguageCodes(db, OTHER)).toEqual(['vi']);
    expect(await code(() => updateLanguage(db, OTHER, 'fr', { name: 'x' }))).toBe('LANGUAGE_NOT_FOUND');
  });

  it('reads a legacy { supported } row and rewrites it on the first change', async () => {
    await db.insert(settings).values({ siteId: SITE, key: 'locales', value: { supported: ['en', 'vi'] }, scope: 'site' });
    expect(await siteLanguageCodes(db, SITE)).toEqual(['en', 'vi']);
    await updateLanguage(db, SITE, 'vi', { name: 'Vietnamese' });
    const value = await stored(SITE);
    expect(value?.languages).toHaveLength(2);
    expect(value?.supported).toEqual(['en', 'vi']);
  });

  it('protects the default language and the fallback chain', async () => {
    await addLanguage(db, SITE, { code: 'fr' });
    await addLanguage(db, SITE, { code: 'fr-CA', fallback: ['fr'] });
    expect(await code(() => updateLanguage(db, SITE, 'en', { enabled: false }))).toBe('LANGUAGE_DEFAULT_DISABLED');
    expect(await code(() => removeLanguage(db, SITE, 'en'))).toBe('LANGUAGE_IS_DEFAULT');
    expect(await code(() => updateLanguage(db, SITE, 'fr', { fallback: ['fr-CA'] }))).toBe('LANGUAGE_FALLBACK_CYCLE');
    expect(await code(() => updateLanguage(db, SITE, 'fr', { fallback: ['de'] }))).toBe('LANGUAGE_FALLBACK_UNKNOWN');
    expect(await code(() => updateLanguage(db, SITE, 'fr', { enabled: false }))).toBe('LANGUAGE_FALLBACK_DISABLED');
  });

  it('reorders only with the complete list', async () => {
    await addLanguage(db, SITE, { code: 'fr' });
    await addLanguage(db, SITE, { code: 'vi' });
    expect(await code(() => reorderLanguages(db, SITE, ['vi', 'en']))).toBe('LANGUAGE_ORDER_MISMATCH');
    expect((await reorderLanguages(db, SITE, ['vi', 'en', 'fr'])).supported).toEqual(['vi', 'en', 'fr']);
  });

  it('changes the default language on the site row and enables it', async () => {
    await addLanguage(db, SITE, { code: 'vi', enabled: false });
    const view = await setDefaultLanguage(db, SITE, 'vi');
    expect(view.defaultLanguage).toBe('vi');
    expect(view.supported).toEqual(['en', 'vi']);
    const [site] = await db.select({ d: sites.defaultLanguage }).from(sites).where(eq(sites.id, SITE));
    expect(site?.d).toBe('vi');
    expect(await code(() => setDefaultLanguage(db, SITE, 'de'))).toBe('LANGUAGE_NOT_FOUND');
    // The old default can now be removed.
    expect((await removeLanguage(db, SITE, 'en')).registry.supported).toEqual(['vi']);
  });

  it('refuses to remove a language with content until confirmed, and never deletes the content', async () => {
    await addLanguage(db, SITE, { code: 'vi' });
    await addLanguage(db, SITE, { code: 'fr', fallback: ['vi'] });
    for (const siteId of [SITE, OTHER]) {
      const [posts] = await db.insert(collections).values({ siteId, name: 'posts' }).returning();
      await db.insert(fields).values([
        { siteId, collectionId: posts!.id, name: 'title', type: 'json', interface: 'translatable-text', translatable: true },
        { siteId, collectionId: posts!.id, name: 'slug', type: 'string', interface: 'input' },
      ]);
      await db.insert(items).values([
        { id: `${siteId}_1`, siteId, collectionId: posts!.id, data: { title: { en: 'Hello', vi: 'Xin chào' }, slug: 'vi' } },
        { id: `${siteId}_2`, siteId, collectionId: posts!.id, data: { title: { en: 'Only', vi: '  ' } } },
        { id: `${siteId}_3`, siteId, collectionId: posts!.id, data: { title: 'not a map' } },
        { id: `${siteId}_4`, siteId, collectionId: posts!.id, data: { title: { vi: 'Đã xoá' } }, deletedAt: new Date() },
      ]);
      await db.insert(translations).values([
        { siteId, language: 'vi', namespace: 'ui', key: 'save', value: 'Lưu' },
        { siteId, language: 'en', namespace: 'ui', key: 'save', value: 'Save' },
      ]);
    }
    expect(await languageUsage(db, SITE, 'vi')).toEqual({ items: 1, strings: 1 });
    expect(await languageUsage(db, SITE, 'fr')).toEqual({ items: 0, strings: 0 });

    let refused: LanguageRegistryError | undefined;
    await removeLanguage(db, SITE, 'vi').catch((err) => (refused = err as LanguageRegistryError));
    expect(refused?.code).toBe('LANGUAGE_IN_USE');
    expect(refused?.details).toEqual({ usage: { items: 1, strings: 1 } });
    expect(await siteLanguageCodes(db, SITE)).toEqual(['en', 'vi', 'fr']);

    const removed = await removeLanguage(db, SITE, 'vi', { confirm: true });
    expect(removed.registry.languages.map((l) => l.code)).toEqual(['en', 'fr']);
    // fr fell back to vi; the link is dropped with the language.
    expect(removed.registry.languages[1]!.fallback).toEqual([]);
    const [item] = await db.select({ data: items.data }).from(items).where(and(eq(items.siteId, SITE), eq(items.id, `${SITE}_1`)));
    expect((item!.data as { title: Record<string, string> }).title.vi).toBe('Xin chào');
    expect(await languageUsage(db, SITE, 'vi')).toEqual({ items: 1, strings: 1 });
    // A language with nothing in it needs no confirmation.
    expect((await removeLanguage(db, SITE, 'fr')).registry.supported).toEqual(['en']);
  });

  it('reports completeness per language over live items of this site only', async () => {
    expect(await languageCompleteness(db, SITE)).toEqual([{ code: 'en', filled: 0, total: 0, percent: 100 }]);
    await addLanguage(db, SITE, { code: 'vi' });
    await addLanguage(db, SITE, { code: 'ja', enabled: false });
    for (const siteId of [SITE, OTHER]) {
      const [posts] = await db.insert(collections).values({ siteId, name: 'posts' }).returning();
      const [pages] = await db.insert(collections).values({ siteId, name: 'pages' }).returning();
      await db.insert(fields).values([
        { siteId, collectionId: posts!.id, name: 'title', type: 'json', interface: 'translatable-text', translatable: true },
        { siteId, collectionId: posts!.id, name: 'body', type: 'json', interface: 'translatable-text', translatable: true },
        { siteId, collectionId: posts!.id, name: 'slug', type: 'string', interface: 'input' },
        { siteId, collectionId: pages!.id, name: 'heading', type: 'json', interface: 'translatable-text', translatable: true },
      ]);
      await db.insert(items).values([
        { id: `${siteId}_p1`, siteId, collectionId: posts!.id, data: { title: { en: 'A', vi: 'Á' }, body: { en: 'B' } } },
        { id: `${siteId}_p2`, siteId, collectionId: posts!.id, data: { title: { en: 'C', vi: ' ' }, body: 'not a map' } },
        { id: `${siteId}_p3`, siteId, collectionId: posts!.id, data: { title: { en: 'gone', vi: 'gone' } }, deletedAt: new Date() },
        { id: `${siteId}_g1`, siteId, collectionId: pages!.id, data: { heading: { vi: 'Chào' } } },
      ]);
    }
    // 2 live posts × 2 fields + 1 page × 1 field = 5 values per language.
    expect(await languageCompleteness(db, SITE)).toEqual([
      { code: 'en', filled: 3, total: 5, percent: 60 },
      { code: 'vi', filled: 2, total: 5, percent: 40 },
      { code: 'ja', filled: 0, total: 5, percent: 0 },
    ]);
    // The other site has only its default language registered.
    expect(await languageCompleteness(db, OTHER)).toEqual([{ code: 'vi', filled: 2, total: 5, percent: 40 }]);
  });

  it('ensureLanguage registers once', async () => {
    expect(await ensureLanguage(db, SITE, 'ja')).toEqual(['en', 'ja']);
    expect(await ensureLanguage(db, SITE, 'ja')).toEqual(['en', 'ja']);
  });
});
