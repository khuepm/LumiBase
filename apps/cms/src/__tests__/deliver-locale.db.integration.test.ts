import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, sql } from 'drizzle-orm';
import { collections, fields, items, pages, settings, sites, type Database } from '@lumibase/database';
import { MemoryCacheProvider, type EdgeCacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { deliverRouter } from '../routes/deliver';

/** `locale` / `fallback` on page delivery and its cache keys (#1164 LM6). */

const SITE = 'site_lm6_deliver';

/** URL-keyed edge cache double (the Workers cache keys by URL only). */
function edge(): EdgeCacheProvider & { store: Map<string, Response> } {
  const store = new Map<string, Response>();
  return {
    store,
    async match(req: Request) {
      const hit = store.get(req.url);
      return hit ? hit.clone() : undefined;
    },
    async put(req: Request, res: Response) {
      store.set(req.url, res.clone());
    },
    async purge(opts: { urls?: string[]; tags?: string[] }) {
      for (const u of opts.urls ?? []) store.delete(u);
      return (opts.urls ?? []).length;
    },
  } as EdgeCacheProvider & { store: Map<string, Response> };
}

describe.skipIf(!hasDbIntegrationUrl)('delivery locale resolution (real PostgreSQL)', () => {
  let db: Database;
  const cache = new MemoryCacheProvider();
  const edgeCache = edge();

  const deliver = (query = '', headers: Record<string, string> = {}) => {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', db as never);
      c.set('runtime', { cache, edgeCache } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.route('/api/v1/deliver', deliverRouter);
    return a.request(`https://cms.example/api/v1/deliver/page/${SITE}/home${query}`, { headers });
  };
  type Payload = {
    sections: Array<{ data: { items: Array<{ id: string; title: unknown }> } }>;
    locale?: { locale: string; fallback: string[]; fallbacks: Record<string, Record<string, string>> };
  };
  const titlesOf = (body: Payload) => body.sections[0]!.data.items.map((i) => i.title);

  beforeAll(async () => {
    db = await connectDbIntegration('deliver-locale');
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: SITE,
      defaultLanguage: 'en',
    });
    const language = (code: string, enabled = true) => ({ code, name: code, direction: 'ltr', enabled, fallback: [] });
    await db.insert(settings).values({
      siteId: SITE,
      key: 'locales',
      value: { version: 1, languages: [language('en'), language('fr'), language('vi'), language('ja', false)], supported: ['en', 'fr', 'vi'] },
    });
    const [col] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
    await db.insert(fields).values({ siteId: SITE, collectionId: col!.id, name: 'title', type: 'string', interface: 'input', translatable: true });
    await db.insert(items).values([
      { siteId: SITE, id: 'lm6d_a', collectionId: col!.id, status: 'published', data: { title: { en: 'Zebra', fr: 'Abeille' } } },
      { siteId: SITE, id: 'lm6d_b', collectionId: col!.id, status: 'published', data: { title: { en: 'Apple' } } },
    ]);
    await db.insert(pages).values({
      siteId: SITE,
      slug: 'home',
      title: 'Home',
      layoutConfig: { sections: [{ id: 's1', component: 'list', source: { collection: 'posts', orderBy: 'title' } }] },
    });
  });

  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  it('without a locale the language maps are delivered as stored', async () => {
    const res = await deliver();
    expect(res.status).toBe(200);
    const body = (await res.json()) as Payload;
    expect(body.locale).toBeUndefined();
    expect(body.sections[0]!.data.items.map((i) => i.title)).toContainEqual({ en: 'Apple' });
  });

  it('with a locale items are flat, sorted in that language, and the payload names the fallbacks', async () => {
    const res = await deliver('?locale=fr');
    expect(res.status).toBe(200);
    const body = (await res.json()) as Payload;
    // French sort: "Abeille" first; the item without French sorts last (NULLS LAST) and falls back to English.
    expect(titlesOf(body)).toEqual(['Abeille', 'Apple']);
    expect(body.locale).toEqual({ locale: 'fr', fallback: ['en'], fallbacks: { lm6d_b: { title: 'en' } } });
  });

  it('fallback=false delivers null for a missing language', async () => {
    const body = (await (await deliver('?locale=fr&fallback=false')).json()) as Payload;
    expect(titlesOf(body)).toEqual(['Abeille', null]);
    expect(body.locale).toEqual({ locale: 'fr', fallback: [], fallbacks: {} });
  });

  it('translations=approved delivers only approved translations, with its own cache entry (#1164 LM12)', async () => {
    await db.update(items).set({ translationStatus: { title: { en: 'approved' } } }).where(eq(items.id, 'lm6d_a'));
    const body = (await (await deliver('?locale=fr&translations=approved')).json()) as Payload & { sections: Array<{ data: { items: Array<Record<string, unknown>> } }> };
    // French "Abeille" is not approved, so the approved English value is used; item b has nothing approved.
    expect(body.sections[0]!.data.items.map((i) => [i.id, i.title])).toEqual(expect.arrayContaining([['lm6d_a', 'Zebra'], ['lm6d_b', null]]));
    expect(body.locale!.fallbacks).toEqual({ lm6d_a: { title: 'en' } });
    expect(JSON.stringify(body)).not.toContain('translationStatus');
    // The unfiltered read is a different cache entry and still returns French.
    expect(titlesOf((await (await deliver('?locale=fr')).json()) as Payload)).toContain('Abeille');
    expect((await deliver('?translations=approved')).status).toBe(400);
    expect((await deliver('?locale=fr&translations=nonsense')).status).toBe(400);
  });

  it('an unknown or disabled locale is a 400 that is never cached', async () => {
    const before = edgeCache.store.size;
    for (const query of ['?locale=de', '?locale=ja', '?locale=fr&fallback=de', '?fallback=false']) {
      const res = await deliver(query);
      expect(res.status, query).toBe(400);
      expect(res.headers.get('cache-control')).toBe('no-store');
      const body = (await res.json()) as { errors: Array<{ code: string; message: string }> };
      expect(body.errors[0]!.code).toBe(query === '?fallback=false' ? 'VALIDATION' : 'LOCALE_NOT_SUPPORTED');
      // The public answer does not list the site's languages.
      expect(body.errors[0]!.message).not.toContain('vi');
    }
    expect(edgeCache.store.size).toBe(before);
  });

  it('cache keys follow the resolved chain: spellings share a copy, fallback changes it', async () => {
    edgeCache.store.clear();
    await deliver('?locale=fr');
    await deliver('?locale=FR');
    await deliver('?locale=fr&fallback=true');
    await deliver('?locale=fr&fallback=en');
    expect(edgeCache.store.size).toBe(1);
    await deliver('?locale=fr&fallback=false');
    await deliver('?locale=vi');
    await deliver();
    expect(edgeCache.store.size).toBe(4);
    // A cached copy of one language is never served for another.
    expect(titlesOf((await (await deliver('?locale=fr&fallback=false')).json()) as Payload)).toEqual(['Abeille', null]);
    expect(titlesOf((await (await deliver('?locale=fr')).json()) as Payload)).toEqual(['Abeille', 'Apple']);
  });

  it('ETag differs per language, so one language never revalidates another', async () => {
    const fr = (await deliver('?locale=fr')).headers.get('etag');
    const vi = (await deliver('?locale=vi')).headers.get('etag');
    const none = (await deliver()).headers.get('etag');
    expect(new Set([fr, vi, none]).size).toBe(3);
    expect((await deliver('?locale=fr', { 'If-None-Match': fr! })).status).toBe(304);
  });
});
