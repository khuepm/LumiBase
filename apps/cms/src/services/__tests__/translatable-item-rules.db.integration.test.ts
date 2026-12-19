import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { collections, fields, settings, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { itemServiceForSystem } from '../item-service-factory';
import { ItemServiceError } from '../item-service';

const SITE = 'site_lm5_rules_a';
const OTHER = 'site_lm5_rules_b';

/** Per-language rules on item writes, against the site's registry (#1164 LM5). */
describe.skipIf(!hasDbIntegrationUrl)('translatable item rules — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('translatable-item-rules');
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
  const failure = async (run: () => Promise<unknown>) => {
    try {
      await run();
    } catch (err) {
      if (err instanceof ItemServiceError) return { code: err.code, status: err.status, issues: err.issues };
      throw err;
    }
    return null;
  };

  it('a slug is unique per language, not across languages', async () => {
    await svc().create('pages', { data: { title: { en: 'About' }, slug: { en: 'about', vi: 've-chung-toi' } } });
    // The same slug in another language is a different value.
    await svc().create('pages', { data: { title: { en: 'Contact' }, slug: { en: 'contact', vi: 'about' } } });

    const clash = await failure(() => svc().create('pages', { data: { title: { en: 'Again' }, slug: { en: 'new', vi: 've-chung-toi' } } }));
    expect(clash).toMatchObject({ code: 'RECORD_NOT_UNIQUE', status: 409 });
    expect(clash!.issues).toEqual([expect.objectContaining({ field: 'slug', code: 'RECORD_NOT_UNIQUE', locale: 'vi' })]);

    // The other site holds none of these values.
    await svc(OTHER).create('pages', { data: { title: { en: 'About' }, slug: { en: 'about', vi: 've-chung-toi' } } });
  });

  it('an update keeps its own slug and still clashes with another item', async () => {
    const first = (await svc().create('pages', { data: { title: { en: 'A' }, slug: { en: 'a' } } })) as { id: string };
    await svc().create('pages', { data: { title: { en: 'B' }, slug: { en: 'b' } } });
    await svc().patch('pages', first.id, { data: { slug: { en: 'a', vi: 'a-vi' } } });
    const clash = await failure(() => svc().patch('pages', first.id, { data: { slug: { en: 'b' } } }));
    expect(clash!.issues?.[0]).toMatchObject({ field: 'slug', locale: 'en' });
  });

  it('a plain unique field is unchanged', async () => {
    await svc().create('pages', { data: { title: { en: 'A' }, code: 'X1' } });
    const clash = await failure(() => svc().create('pages', { data: { title: { en: 'B' }, code: 'X1' } }));
    expect(clash).toMatchObject({ code: 'RECORD_NOT_UNIQUE' });
    expect(clash!.issues?.[0]).toEqual({ field: 'code', code: 'RECORD_NOT_UNIQUE', message: expect.any(String) });
  });

  it('required names the missing language; a language outside the registry is refused', async () => {
    const missing = await failure(() => svc().create('pages', { data: { title: { vi: 'Chào' } } }));
    expect(missing).toMatchObject({ code: 'VALIDATION', status: 400 });
    expect(missing!.issues).toEqual([expect.objectContaining({ field: 'title.en', code: 'required', locale: 'en' })]);

    const unknown = await failure(() => svc().create('pages', { data: { title: { en: 'Hi', fr: 'Salut' } } }));
    expect(unknown!.issues).toEqual([expect.objectContaining({ field: 'title.fr', code: 'locale_not_supported', locale: 'fr' })]);

    // A disabled language of the registry can be written.
    await svc().create('pages', { data: { title: { en: 'Hi', ja: 'こんにちは' } } });
  });
});
