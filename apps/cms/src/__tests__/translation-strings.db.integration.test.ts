import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { settings, sites, translations, type Database } from '@lumibase/database';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { translationsRouter } from '../routes/translations';

/** Translation strings: fallback, missing, bulk upsert, import and export (#1164 LM10). */

const SITE = 'lm10_site';
const OTHER = 'lm10_other';

describe.skipIf(!hasDbIntegrationUrl)('translation strings (real PostgreSQL)', () => {
  let db: Database;

  const app = (siteId = SITE) => {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', db as never);
      c.set('siteId', siteId);
      await next();
    });
    a.route('/api/v1/translations', translationsRouter);
    return a;
  };
  const get = async (path: string, siteId = SITE) => {
    const res = await app(siteId).request(`https://cms.example/api/v1/translations${path}`);
    return { status: res.status, body: (await res.json()) as { data: never; meta?: never; errors?: Array<{ code: string; message: string; details?: unknown[] }> } };
  };
  const post = async (path: string, body: unknown, siteId = SITE) => {
    const res = await app(siteId).request(`https://cms.example/api/v1/translations${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as { data: never; errors?: Array<{ code: string; message: string; details?: unknown[] }> } };
  };
  const stored = (siteId = SITE) =>
    db
      .select({ language: translations.language, namespace: translations.namespace, key: translations.key, value: translations.value, status: translations.status })
      .from(translations)
      .where(eq(translations.siteId, siteId))
      .orderBy(translations.namespace, translations.key, translations.language);

  beforeAll(async () => {
    db = await connectDbIntegration('translation-strings');
    for (const id of [SITE, OTHER]) {
      await db.delete(sites).where(eq(sites.id, id));
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
        id,
        name: id,
        defaultLanguage: 'en',
      });
    }
    const language = (code: string, fallback: string[] = []) => ({ code, name: code, direction: 'ltr', enabled: true, fallback });
    await db.insert(settings).values({
      siteId: SITE,
      key: 'locales',
      value: { version: 1, languages: [language('en'), language('pt'), language('pt-BR', ['pt']), language('vi')], supported: ['en', 'pt', 'pt-BR', 'vi'] },
    });
  });
  afterAll(async () => {
    for (const id of [SITE, OTHER]) await db.delete(sites).where(eq(sites.id, id));
  });
  beforeEach(async () => {
    await db.delete(translations).where(eq(translations.siteId, SITE));
    await db.delete(translations).where(eq(translations.siteId, OTHER));
    await db.insert(translations).values([
      { siteId: SITE, language: 'en', namespace: 'ui', key: 'save', value: 'Save' },
      { siteId: SITE, language: 'en', namespace: 'ui', key: 'cancel', value: 'Cancel' },
      { siteId: SITE, language: 'en', namespace: 'ui', key: 'delete', value: 'Delete' },
      { siteId: SITE, language: 'pt', namespace: 'ui', key: 'save', value: 'Guardar' },
      { siteId: SITE, language: 'pt', namespace: 'ui', key: 'cancel', value: 'Cancelar' },
      { siteId: SITE, language: 'pt-BR', namespace: 'ui', key: 'save', value: 'Salvar' },
      { siteId: SITE, language: 'pt-BR', namespace: 'ui', key: 'cancel', value: '   ' },
      { siteId: SITE, language: 'vi', namespace: 'ui', key: 'delete', value: 'Xoá (máy)', status: 'missing' },
      { siteId: OTHER, language: 'en', namespace: 'ui', key: 'save', value: 'Other site' },
    ]);
  });

  describe('fallback', () => {
    it('without fallback the list is only what the language itself has', async () => {
      const { body } = await get('?namespace=ui&language=pt-BR');
      expect((body.data as Array<{ key: string }>).map((r) => r.key).sort()).toEqual(['cancel', 'save']);
    });

    it('a missing or blank string comes from the next language of the chain, then the default', async () => {
      const { status, body } = await get('?namespace=ui&language=pt-BR&fallback=true');
      expect(status).toBe(200);
      const rows = body.data as Array<{ key: string; value: string; language: string }>;
      expect(rows.map((r) => [r.key, r.value, r.language])).toEqual([
        ['cancel', 'Cancelar', 'pt'],
        ['delete', 'Delete', 'en'],
        ['save', 'Salvar', 'pt-BR'],
      ]);
      expect(body.meta).toEqual({ language: 'pt-BR', fallback: ['pt', 'en'] });
    });

    it('fallback without a language is refused', async () => {
      const { status, body } = await get('?fallback=true');
      expect(status).toBe(400);
      expect(body.errors?.[0]?.code).toBe('VALIDATION');
    });

    it('never reads another site', async () => {
      const { body } = await get('?namespace=ui&language=en&fallback=true', OTHER);
      expect((body.data as Array<{ value: string }>).map((r) => r.value)).toEqual(['Other site']);
    });
  });

  describe('missing', () => {
    it('lists keys the language lacks, with the default-language string to translate from', async () => {
      const { body } = await get('?namespace=ui&missing=pt-BR');
      expect((body.data as Array<{ key: string; language: string }>).map((r) => [r.key, r.language])).toEqual([
        ['cancel', 'en'],
        ['delete', 'en'],
      ]);
    });
    it('a string with status missing still counts as missing', async () => {
      const { body } = await get('?namespace=ui&missing=vi');
      expect((body.data as Array<{ key: string }>).map((r) => r.key)).toEqual(['cancel', 'delete', 'save']);
    });
    it('is empty for a language that has everything', async () => {
      const { body } = await get('?namespace=ui&missing=en');
      expect(body.data).toEqual([]);
    });
  });

  describe('bulk upsert', () => {
    it('creates new strings and updates existing ones in one call', async () => {
      const { status, body } = await post('/bulk', {
        entries: [
          { language: 'vi', namespace: 'ui', key: 'save', value: 'Lưu' },
          { language: 'pt_br', namespace: 'ui', key: 'cancel', value: 'Cancelar (BR)' },
          { language: 'vi', namespace: 'ui', key: 'delete', value: 'Xoá', status: 'review' },
        ],
      });
      expect(status).toBe(200);
      expect(body.data).toEqual({ created: 1, updated: 2, total: 3 });
      const rows = await stored();
      expect(rows.find((r) => r.language === 'vi' && r.key === 'save')).toMatchObject({ value: 'Lưu', status: 'approved' });
      // The language code is stored in canonical form.
      expect(rows.find((r) => r.language === 'pt-BR' && r.key === 'cancel')?.value).toBe('Cancelar (BR)');
      expect(rows.find((r) => r.language === 'vi' && r.key === 'delete')).toMatchObject({ value: 'Xoá', status: 'review' });
    });

    it('an entry without a status keeps the stored status', async () => {
      await post('/bulk', { entries: [{ language: 'vi', namespace: 'ui', key: 'delete', value: 'Xoá' }] });
      const rows = await stored();
      expect(rows.find((r) => r.language === 'vi' && r.key === 'delete')).toMatchObject({ value: 'Xoá', status: 'missing' });
    });

    it('the last of two entries for the same key wins', async () => {
      const { body } = await post('/bulk', {
        entries: [
          { language: 'vi', namespace: 'ui', key: 'save', value: 'A' },
          { language: 'vi', namespace: 'ui', key: 'save', value: 'B' },
        ],
      });
      expect(body.data).toEqual({ created: 1, updated: 0, total: 1 });
      expect((await stored()).find((r) => r.language === 'vi' && r.key === 'save')?.value).toBe('B');
    });

    it('refuses the whole call when one entry is invalid, and writes nothing', async () => {
      const before = await stored();
      const { status, body } = await post('/bulk', {
        entries: [
          { language: 'vi', namespace: 'ui', key: 'ok', value: 'Ổn' },
          { language: 'not a language', namespace: 'ui', key: 'bad', value: 'x' },
        ],
      });
      expect(status).toBe(400);
      expect(body.errors?.[0]?.code).toBe('VALIDATION');
      expect(await stored()).toEqual(before);
    });

    it('writes only to the caller site', async () => {
      await post('/bulk', { entries: [{ language: 'en', namespace: 'ui', key: 'save', value: 'Changed' }] });
      const [other] = await db.select().from(translations).where(and(eq(translations.siteId, OTHER), eq(translations.key, 'save')));
      expect(other?.value).toBe('Other site');
    });
  });

  describe('export and import', () => {
    it('exports JSON grouped by language and namespace', async () => {
      const { body } = await get('/export?format=json&language=pt');
      const data = body.data as { format: string; count: number; content: string; filename: string };
      expect(data).toMatchObject({ format: 'json', count: 2, filename: 'translations.json' });
      expect(JSON.parse(data.content)).toEqual({ pt: { ui: { cancel: 'Cancelar', save: 'Guardar' } } });
    });

    it('a CSV export imports back unchanged, into another site', async () => {
      const { body } = await get('/export?format=csv');
      const csv = (body.data as { content: string }).content;
      expect(csv.split('\n')[0]).toBe('namespace,key,language,value,status');
      await db.delete(translations).where(eq(translations.siteId, OTHER));
      const imported = await post('/import', { format: 'csv', content: csv }, OTHER);
      expect(imported.status).toBe(200);
      expect(imported.body.data).toMatchObject({ created: 8, updated: 0, total: 8, dryRun: false });
      expect(await stored(OTHER)).toEqual(await stored());
    });

    it('imports nested JSON as dotted keys, and a dry run writes nothing', async () => {
      const content = JSON.stringify({ vi: { ui: { nav: { home: 'Trang chủ', posts: 'Bài viết' } } } });
      const before = await stored();
      const dry = await post('/import', { format: 'json', content, dryRun: true });
      expect(dry.body.data).toEqual({ created: 0, updated: 0, total: 2, dryRun: true });
      expect(await stored()).toEqual(before);

      const real = await post('/import', { format: 'json', content });
      expect(real.body.data).toMatchObject({ created: 2, total: 2 });
      expect((await stored()).filter((r) => r.language === 'vi').map((r) => r.key)).toEqual(['delete', 'nav.home', 'nav.posts']);
    });

    it('a value that looks like a spreadsheet formula survives the CSV round trip', async () => {
      await post('/bulk', { entries: [{ language: 'en', namespace: 'ui', key: 'formula', value: '=SUM(A1), "quoted"\nsecond line' }] });
      const csv = ((await get('/export?format=csv&language=en')).body.data as { content: string }).content;
      expect(csv).toContain(`"'=SUM(A1), ""quoted""`);
      await post('/import', { format: 'csv', content: csv }, OTHER);
      expect((await stored(OTHER)).find((r) => r.key === 'formula')?.value).toBe('=SUM(A1), "quoted"\nsecond line');
    });

    it('names the rows that are wrong and imports nothing', async () => {
      const before = await stored();
      const { status, body } = await post('/import', {
        format: 'csv',
        content: 'namespace,key,language,value\nui,ok,vi,Ổn\nui,bad,klingon!,x\n',
      });
      expect(status).toBe(400);
      expect(body.errors?.[0]?.message).toBe('1 of 2 strings are not valid; nothing was imported.');
      expect(body.errors?.[0]?.details).toEqual([expect.objectContaining({ row: 3 })]);
      expect(await stored()).toEqual(before);
    });

    it('exports XLIFF 1.2 against the default language and imports the target back (#1362)', async () => {
      const { status, body } = await get('/export?format=xliff12&language=pt-br');
      expect(status).toBe(200);
      const data = body.data as { format: string; count: number; content: string; filename: string };
      // Units: every ui key en or pt-BR has; pt (another language) is not read.
      expect(data).toMatchObject({ format: 'xliff12', count: 3, filename: 'translations.en-pt-BR.xlf' });
      expect(data.content).toContain('source-language="en" target-language="pt-BR"');
      expect(data.content).not.toContain('Guardar');
      await db.delete(translations).where(eq(translations.siteId, OTHER));
      const imported = await post('/import', { format: 'xliff', content: data.content }, OTHER);
      expect(imported.body.data).toMatchObject({ created: 2, updated: 0, total: 2, dryRun: false });
      expect(await stored(OTHER)).toEqual((await stored()).filter((r) => r.language === 'pt-BR'));
    });

    it('exports XLIFF 2.0 with ?source=, and a dry run writes nothing', async () => {
      const { body } = await get('/export?format=xliff20&language=pt-BR&source=pt');
      const content = (body.data as { content: string }).content;
      expect(content).toContain('srcLang="pt" trgLang="pt-BR"');
      expect(content).toContain('<source>Guardar</source>');
      const before = await stored();
      const dry = await post('/import', { format: 'xliff20', content, dryRun: true });
      expect(dry.body.data).toEqual({ created: 0, updated: 0, total: 2, dryRun: true });
      expect(await stored()).toEqual(before);
      const wrong = await post('/import', { format: 'xliff12', content });
      expect(wrong.status).toBe(400);
      expect(wrong.body.errors?.[0]?.message).toBe('The file is XLIFF 2.0, not 1.2.');
    });

    it('XLIFF export needs a target language other than the source', async () => {
      expect((await get('/export?format=xliff12')).status).toBe(400);
      const same = await get('/export?format=xliff20&language=en');
      expect(same.status).toBe(400);
      expect(same.body.errors?.[0]?.message).toContain('is the source language');
    });

    it('names the XLIFF units that are wrong and imports nothing', async () => {
      const before = await stored();
      const content = '<xliff version="1.2"><file original="ui" target-language="vi"><body><trans-unit id="ok"><source>a</source><target>b</target></trans-unit><trans-unit id="ph"><source>a</source><target>x<ph id="1"/></target></trans-unit></body></file></xliff>';
      const { status, body } = await post('/import', { format: 'xliff', content });
      expect(status).toBe(400);
      expect(body.errors?.[0]?.message).toBe('1 of 2 strings are not valid; nothing was imported.');
      expect(body.errors?.[0]?.details).toEqual([expect.objectContaining({ row: 2 })]);
      expect(await stored()).toEqual(before);
    });

    it('refuses a CSV without the needed columns, and broken JSON', async () => {
      const csv = await post('/import', { format: 'csv', content: 'key,value\nsave,Lưu\n' });
      expect(csv.body.errors?.[0]?.message).toBe('The CSV header is missing: namespace, language.');
      const json = await post('/import', { format: 'json', content: '{not json' });
      expect(json.status).toBe(400);
      expect(json.body.errors?.[0]?.message).toBe('The file is not valid JSON.');
    });
  });
});
