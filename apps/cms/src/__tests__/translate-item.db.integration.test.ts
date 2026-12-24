import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import { collections, fields, glossary, items, permissions as permissionsTable, policies, rolePolicies, roles, settings, sites, translationMemory, type Database } from '@lumibase/database';
import { MemoryCacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { tmRouter } from '../routes/translation-memory';
import { runTranslateNode } from '../services/flow-translate';
import { MtProviderError } from '../services/machine-translation';
import type { MtProvider } from '../services/translation-memory';

/** Translate an item's fields through a real provider client over mocked HTTP (#1164 LM11). */

const SITE = 'lm11_site';
const KEY = 'lm11-test-deepl-key';
/** `/tm` needs a real grant since the review hardening; the suite's member holds it through this role. */
const TRANSLATOR_ROLE = 'lm11_translator';

describe.skipIf(!hasDbIntegrationUrl)('POST /api/v1/tm/translate-item (real PostgreSQL, mocked provider HTTP)', () => {
  let db: Database;
  const cache = new MemoryCacheProvider();

  const post = async (path: string, body: unknown, env: Record<string, unknown> = { DEEPL_API_KEY: KEY }) => {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', db as never);
      c.set('siteId', SITE);
      c.set('runtime', { cache } as unknown as AppEnv['Variables']['runtime']);
      c.set('auth', { userId: 'u_lm11', siteId: SITE, kind: 'user', roleId: TRANSLATOR_ROLE } as never);
      await next();
    });
    a.route('/api/v1/tm', tmRouter);
    const res = await a.request(
      `https://cms.example/api/v1/tm${path}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      env as never,
    );
    return { status: res.status, body: (await res.json()) as { data: never; errors?: Array<{ code: string; message: string }> } };
  };

  /** DeepL double: answers `[<target>] <text>` and records every request. */
  const deepl = () => {
    const seen: Array<{ url: string; auth: string; body: { text: string[]; source_lang: string; target_lang: string; context?: string } }> = [];
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body)) as (typeof seen)[number]['body'];
      seen.push({ url: String(url), auth: (init?.headers as Record<string, string>).authorization!, body });
      return new Response(JSON.stringify({ translations: [{ text: `[${body.target_lang}] ${body.text[0]}` }] }), { status: 200 });
    });
    vi.stubGlobal('fetch', fetchMock);
    return seen;
  };

  beforeAll(async () => {
    db = await connectDbIntegration('translate-item');
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
      id: SITE,
      name: SITE,
      defaultLanguage: 'en',
    });
    await db.insert(roles).values({ id: TRANSLATOR_ROLE, siteId: SITE, name: 'Translator', adminAccess: false, appAccess: true });
    const [policy] = await db.insert(policies).values({ siteId: SITE, name: 'Translator', adminAccess: false, appAccess: true }).returning();
    await db.insert(permissionsTable).values([
      { siteId: SITE, policyId: policy!.id, collection: 'lumibase_translation_memory', action: 'read', fields: ['*'] },
      { siteId: SITE, policyId: policy!.id, collection: 'lumibase_machine_translation', action: 'create', fields: ['*'] },
    ]);
    await db.insert(rolePolicies).values({ roleId: TRANSLATOR_ROLE, policyId: policy!.id, priority: 0 });
    const [col] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
    const field = (name: string, extra: Record<string, unknown> = {}) => ({
      siteId: SITE,
      collectionId: col!.id,
      name,
      type: 'string',
      interface: 'input',
      translatable: true,
      ...extra,
    });
    await db.insert(fields).values([
      field('title'),
      field('slug', { interface: 'slug' }),
      field('body', { type: 'json', interface: 'rich-text' }),
      field('views', { type: 'integer', interface: 'input' }),
      field('sku', { translatable: false }),
    ]);
    await db.insert(translationMemory).values({
      siteId: SITE,
      sourceLang: 'en',
      targetLang: 'vi',
      sourceText: 'Hello world',
      targetText: 'Xin chào thế giới',
      quality: 100,
    });
    await db.insert(glossary).values({ siteId: SITE, sourceLang: 'en', targetLang: 'vi', term: 'LumiBase', translation: 'LumiBase', rule: 'do-not-translate' });
  });
  afterAll(async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  const values = {
    title: 'Hello world',
    slug: 'hello-world',
    body: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'About LumiBase' }] }] },
    views: 12,
    sku: 'ABC-1',
    nope: 'x',
  };

  it('answers 503 MT_NOT_CONFIGURED when no provider is configured, and calls nothing', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { status, body } = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values }, {});
    expect(status).toBe(503);
    expect(body.errors?.[0]).toMatchObject({ code: 'MT_NOT_CONFIGURED' });
    expect(fetchMock).not.toHaveBeenCalled();

    const single = await post('/translate', { text: 'Something new', from: 'en', to: 'vi' }, {});
    expect(single.status).toBe(503);
    expect(single.body.errors?.[0]?.code).toBe('MT_NOT_CONFIGURED');
  });

  it('translates text, slug and rich text; uses translation memory first; skips the rest', async () => {
    const seen = deepl();
    const { status, body } = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values });
    expect(status).toBe(200);
    const data = body.data as {
      values: Record<string, unknown>;
      skipped: Array<{ field: string; reason: string }>;
      provider: string;
      texts: { memory: number; provider: number };
    };
    // An exact translation-memory match never reaches the provider.
    expect(data.values.title).toBe('Xin chào thế giới');
    // The slug is translated from its words (here a translation-memory match) and made URL-safe.
    expect(data.values.slug).toBe('xin-chao-the-gioi');
    expect(data.values.body).toEqual({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '[VI] About LumiBase' }] }] });
    expect(data.skipped).toEqual([
      { field: 'views', reason: 'not_text' },
      { field: 'sku', reason: 'not_translatable' },
      { field: 'nope', reason: 'unknown_field' },
    ]);
    expect(data.provider).toBe('deepl');
    expect(data.texts).toEqual({ memory: 2, provider: 1 });

    expect(seen.map((call) => call.body.text[0])).toEqual(['About LumiBase']);
    expect(seen.every((call) => call.auth === `DeepL-Auth-Key ${KEY}` && call.url === 'https://api.deepl.com/v2/translate')).toBe(true);
    // The glossary reaches the provider.
    expect(seen[0]!.body.context).toContain('LumiBase');
    // The item is not saved: the endpoint only returns values (provider
    // translations are remembered in translation memory, so a retry is free).
    expect(JSON.stringify(body)).not.toContain(KEY);
  });

  it('turns a provider failure into 502 with a message that has no credential', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(`{"message":"${KEY}"}`, { status: 456 })));
    const { status, body } = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { slug: 'a-b' } });
    expect(status).toBe(502);
    expect(body.errors?.[0]).toEqual({ code: 'MT_PROVIDER_ERROR', message: 'The DeepL character quota is used up.' });
  });

  it('refuses the same source and target, an unknown collection and an unconfigured named provider', async () => {
    deepl();
    expect((await post('/translate-item', { collection: 'posts', from: 'en', to: 'en', values: {} })).status).toBe(400);
    expect((await post('/translate-item', { collection: 'nope', from: 'en', to: 'vi', values: {} })).status).toBe(404);
    const named = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { slug: 'a-b' }, provider: 'llm' });
    expect(named.status).toBe(503);
    expect(named.body.errors?.[0]?.message).toBe('Translation provider "llm" is not configured.');
  });

  describe('translate Flow operation', () => {
    const fake = (): Map<string, MtProvider> =>
      new Map([['llm', { name: 'llm', translate: async ({ text, to }) => (to === 'fr' ? Promise.reject(new MtProviderError('llm', 'The language model returned no translation.')) : `[${to}] ${text}`) }]]);
    const ctx = (input: Record<string, unknown> = {}) => ({ input, steps: {}, env: { db, siteId: SITE } });

    beforeAll(async () => {
      await db.insert(settings).values({
        siteId: SITE,
        key: 'locales',
        value: { supported: ['en', 'vi', 'fr'], languages: [{ code: 'en' }, { code: 'vi' }, { code: 'fr' }] },
      });
      const [col] = await db.select({ id: collections.id }).from(collections).where(eq(collections.siteId, SITE));
      await db.insert(items).values({
        id: 'lm11_post',
        siteId: SITE,
        collectionId: col!.id,
        data: { title: { en: 'Fresh title', vi: 'Tiêu đề cũ' }, views: 3, sku: 'ABC-1' },
      });
    });

    it('returns translations per language and does not write the item', async () => {
      const out = await runTranslateNode(ctx({ event: { collection: 'posts', itemId: 'lm11_post' } }), { to: ['vi'] }, fake());
      expect(out).toMatchObject({ branch: 'translated', from: 'en', provider: 'llm', translations: { vi: { title: '[vi] Fresh title' } }, failed: [] });
      const [row] = await db.select({ data: items.data }).from(items).where(and(eq(items.siteId, SITE), eq(items.id, 'lm11_post')));
      expect((row!.data as { title: Record<string, string> }).title).toEqual({ en: 'Fresh title', vi: 'Tiêu đề cũ' });
    });

    it('defaults to every other language and reports the one that failed without losing the rest', async () => {
      const out = await runTranslateNode(ctx(), { collection: 'posts', itemId: 'lm11_post' }, fake());
      expect(out.branch).toBe('error');
      expect(out.translations).toEqual({ vi: { title: '[vi] Fresh title' } });
      expect(out.failed).toEqual([{ language: 'fr', code: 'MT_PROVIDER_ERROR', message: 'The language model returned no translation.' }]);
    });

    it('refuses a language outside the site, a missing item and a run with no provider', async () => {
      expect((await runTranslateNode(ctx(), { collection: 'posts', itemId: 'lm11_post', to: 'ja' }, fake())).error?.code).toBe('VALIDATION');
      expect((await runTranslateNode(ctx(), { collection: 'posts', itemId: 'nope', to: 'vi' }, fake())).error?.code).toBe('NOT_FOUND');
      expect((await runTranslateNode(ctx(), { to: 'vi' }, fake())).error?.code).toBe('VALIDATION');
      const none = await runTranslateNode(ctx(), { collection: 'posts', itemId: 'lm11_post', to: 'vi' }, new Map());
      expect(none.branch).toBe('error');
      expect(none.failed[0]).toMatchObject({ language: 'vi', code: 'MT_NOT_CONFIGURED' });
    });
  });

  it('passes the site style guide to a provider that takes instructions', async () => {
    await db.insert(settings).values({ siteId: SITE, key: 'translation', value: { styleGuide: 'Keep it informal.' } });
    const { readTranslationStyleGuide } = await import('../services/item-translation');
    expect(await readTranslationStyleGuide(db as never, SITE)).toBe('Keep it informal.');
    expect(await readTranslationStyleGuide(db as never, 'another_site')).toBeNull();
  });
});
