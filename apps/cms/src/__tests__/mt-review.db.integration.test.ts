import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { and, eq, sql } from 'drizzle-orm';
import {
  collections,
  fields,
  glossary,
  items,
  permissions as permissionsTable,
  policies,
  rolePolicies,
  roles,
  settings,
  sites,
  translationMemory,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { tmRouter } from '../routes/translation-memory';
import { runTranslateNode } from '../services/flow-translate';
import { TM_FUZZY_CELL_BUDGET, newTmWorkBudget, type MtProvider } from '../services/translation-memory';
import { matchTranslationMemory } from '../services/translation-memory-store';

/**
 * Review follow-ups on `/api/v1/tm` (security hardening, MT budget), REAL
 * PostgreSQL, every DeepL request a stubbed `fetch`:
 *
 *  A1  every route needs a real grant (`lumibase_translation_memory`,
 *      `lumibase_machine_translation`), not only a caller class.
 *  A2  translation-memory work per request is bounded (row loads, threshold,
 *      comparisons), and writes stop at a per-site row cap.
 *  A3  an item is sized against the budget before its first paid call,
 *      texts are batched, and what was paid for is remembered.
 */

const SITE = 'mtrev_site';
const KEY = 'mtrev-test-deepl-key';
const ROLE_TRANSLATOR = 'mtrev_role_translator';
const ROLE_READER = 'mtrev_role_reader';
const ROLE_NONE = 'mtrev_role_none';

type Body = { data?: Record<string, unknown>; meta?: Record<string, unknown>; errors?: Array<{ code: string; message: string }> };

const editor = { userId: 'u_mtrev_editor', siteId: SITE, roles: [], roleId: ROLE_TRANSLATOR };
const member = { userId: 'u_mtrev_member', siteId: SITE, roles: [], roleId: ROLE_NONE };
const readKey = { type: 'api_key', apiKeyId: 'k_mtrev_ro', siteId: SITE, roles: [], roleId: ROLE_READER, apiKey: { id: 'k_mtrev_ro', prefix: 'lbk_mtrevro', scope: 'site' } };
const secretKey = { type: 'api_key', apiKeyId: 'k_mtrev_secret', siteId: SITE, roles: [], apiKey: { id: 'k_mtrev_secret', prefix: 'lbk_mtrevsk', scope: 'site' } };

describe.skipIf(!hasDbIntegrationUrl)('/api/v1/tm review hardening (real PostgreSQL, stubbed DeepL)', () => {
  let db: Database;
  let cache: CacheProvider;
  /** Texts DeepL received, and the number of DeepL requests. */
  let texts: string[];
  let requests: number;
  let failRequest: number | null;

  const call = async (
    method: string,
    path: string,
    body?: unknown,
    opts: { env?: Record<string, unknown>; auth?: Record<string, unknown> } = {},
  ) => {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', db as never);
      c.set('siteId', SITE);
      c.set('runtime', { cache } as unknown as AppEnv['Variables']['runtime']);
      c.set('auth', (opts.auth ?? editor) as never);
      await next();
    });
    a.route('/api/v1/tm', tmRouter);
    const res = await a.request(
      `https://cms.example/api/v1/tm${path}`,
      { method, headers: { 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) },
      (opts.env ?? { DEEPL_API_KEY: KEY }) as never,
    );
    return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
  };
  const post = (path: string, body: unknown, opts?: Parameters<typeof call>[3]) => call('POST', path, body, opts);
  const doc = (n: number, prefix = 'p', size = 0) => ({
    type: 'doc',
    content: Array.from({ length: n }, (_, i) => ({ type: 'paragraph', content: [{ type: 'text', text: `${prefix}${i}${'.'.repeat(size)}` }] })),
  });

  beforeAll(async () => {
    db = await connectDbIntegration('mt-review');
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE, defaultLanguage: 'en' });
    const [col] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
    await db.insert(fields).values([
      { siteId: SITE, collectionId: col!.id, name: 'title', type: 'json', interface: 'input', translatable: true },
      { siteId: SITE, collectionId: col!.id, name: 'body', type: 'json', interface: 'rich-text', translatable: true },
    ]);
    await db.insert(roles).values([
      { id: ROLE_TRANSLATOR, siteId: SITE, name: 'Translator', adminAccess: false, appAccess: true },
      { id: ROLE_READER, siteId: SITE, name: 'Reader', adminAccess: false, appAccess: true },
      { id: ROLE_NONE, siteId: SITE, name: 'No grants', adminAccess: false, appAccess: true },
    ]);
    const [translator] = await db.insert(policies).values({ siteId: SITE, name: 'Translator', adminAccess: false, appAccess: true }).returning();
    const [reader] = await db.insert(policies).values({ siteId: SITE, name: 'Reader', adminAccess: false, appAccess: true }).returning();
    await db.insert(permissionsTable).values([
      ...(['read', 'create', 'update', 'delete'] as const).map((action) => ({ siteId: SITE, policyId: translator!.id, collection: 'lumibase_translation_memory', action, fields: ['*'] })),
      { siteId: SITE, policyId: translator!.id, collection: 'lumibase_machine_translation', action: 'create', fields: ['*'] },
      { siteId: SITE, policyId: reader!.id, collection: 'lumibase_translation_memory', action: 'read', fields: ['*'] },
    ]);
    await db.insert(rolePolicies).values([
      { roleId: ROLE_TRANSLATOR, policyId: translator!.id, priority: 0 },
      { roleId: ROLE_READER, policyId: reader!.id, priority: 0 },
    ]);
    await db.insert(settings).values({ siteId: SITE, key: 'locales', value: { supported: ['en', 'vi'], languages: [{ code: 'en' }, { code: 'vi' }] } });
    await db.insert(items).values({ id: 'mtrev_post', siteId: SITE, collectionId: col!.id, data: { title: { en: 'Fresh title' }, body: { en: doc(3, 'flow') } } });
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE));
  });
  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    texts = [];
    requests = 0;
    failRequest = null;
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        requests += 1;
        if (failRequest === requests) return new Response('{}', { status: 500 });
        const body = JSON.parse(String(init?.body)) as { text: string[]; target_lang: string };
        texts.push(...body.text);
        return new Response(JSON.stringify({ translations: body.text.map((text) => ({ text: `[${body.target_lang}] ${text}` })) }), { status: 200 });
      }),
    );
    await db.delete(translationMemory).where(eq(translationMemory.siteId, SITE));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('A1: every route needs a real grant', () => {
    const seedEntry = async () => {
      const [row] = await db.insert(translationMemory).values({ siteId: SITE, sourceLang: 'en', targetLang: 'vi', sourceText: 'Hello', targetText: 'Xin chào' }).returning();
      return row!.id;
    };

    it('a member with no permission can neither read, write, delete nor spend', async () => {
      const id = await seedEntry();
      const entry = { sourceLang: 'en', targetLang: 'vi', sourceText: 'Buy', targetText: 'scam.example' };
      expect((await call('GET', '', undefined, { auth: member })).status).toBe(403);
      expect((await post('', entry, { auth: member })).status).toBe(403);
      expect((await call('PATCH', `/${id}`, { targetText: 'poisoned' }, { auth: member })).status).toBe(403);
      expect((await call('DELETE', `/${id}`, undefined, { auth: member })).status).toBe(403);
      expect((await post('/lookup', { query: 'Hello', sourceLang: 'en', targetLang: 'vi' }, { auth: member })).status).toBe(403);
      expect((await post('/translate', { text: 'Paid', from: 'en', to: 'vi' }, { auth: member })).status).toBe(403);
      expect((await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(2) } }, { auth: member })).status).toBe(403);
      expect(requests).toBe(0);
      const rows = await db.select().from(translationMemory).where(eq(translationMemory.siteId, SITE));
      expect(rows.map((r) => [r.sourceText, r.targetText])).toEqual([['Hello', 'Xin chào']]);
    });

    it('a secret API key without grants is refused; a read-only key reads and nothing else', async () => {
      await seedEntry();
      expect((await post('/translate', { text: 'Paid', from: 'en', to: 'vi' }, { auth: secretKey })).status).toBe(403);
      expect((await call('GET', '', undefined, { auth: secretKey })).status).toBe(403);

      const list = await call('GET', '', undefined, { auth: readKey });
      expect(list.status).toBe(200);
      const lookup = await post('/lookup', { query: 'Hello', sourceLang: 'en', targetLang: 'vi' }, { auth: readKey });
      expect(lookup.status).toBe(200);
      expect((await post('', { sourceLang: 'en', targetLang: 'vi', sourceText: 'a', targetText: 'b' }, { auth: readKey })).status).toBe(403);
      const id = (list.body.data as unknown as Array<{ id: string }>)[0]!.id;
      expect((await call('DELETE', `/${id}`, undefined, { auth: readKey })).status).toBe(403);
      expect((await post('/translate', { text: 'Paid', from: 'en', to: 'vi' }, { auth: readKey })).status).toBe(403);
      expect(requests).toBe(0);
    });

    it('positive control: a translator reads, writes, deletes and translates', async () => {
      const created = await post('', { sourceLang: 'en', targetLang: 'vi', sourceText: 'Good day', targetText: 'Chúc ngày tốt' });
      expect(created.status).toBe(201);
      const id = (created.body.data as unknown as { id: string }).id;
      expect((await call('GET', '')).status).toBe(200);
      expect((await call('PATCH', `/${id}`, { targetText: 'Ngày tốt' })).status).toBe(200);
      expect((await post('/lookup', { query: 'Good day', sourceLang: 'en', targetLang: 'vi' })).status).toBe(200);
      expect((await post('/translate', { text: 'Paid', from: 'en', to: 'vi' })).status).toBe(200);
      expect((await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(2) } })).status).toBe(200);
      expect((await call('DELETE', `/${id}`)).status).toBe(200);
      expect(requests).toBe(2);
    });
  });

  describe('A2: bounded translation-memory work', () => {
    it('a lookup against many long rows with threshold 0 stays fast', async () => {
      const rows = Array.from({ length: 800 }, (_, i) => ({
        siteId: SITE, sourceLang: 'en', targetLang: 'vi', sourceText: `${'x'.repeat(1_980)}${String(i).padStart(10, '0')}`, targetText: `t${i}`,
      }));
      for (let i = 0; i < rows.length; i += 200) await db.insert(translationMemory).values(rows.slice(i, i + 200));
      const res = await post('/lookup', { query: 'q'.repeat(1_999), sourceLang: 'en', targetLang: 'vi', threshold: 0 });
      expect(res.status).toBe(200);
      expect(res.body.data?.match).toBeNull();
      // Work is counted, not timed (round 2): the same lookup with a visible budget.
      const budget = newTmWorkBudget();
      await matchTranslationMemory(db, { siteId: SITE, from: 'en', to: 'vi', texts: ['q'.repeat(1_999)], threshold: 0, budget });
      expect(budget.cellsUsed).toBeLessThanOrEqual(TM_FUZZY_CELL_BUDGET);
      // The floor is reported, not silently applied.
      expect(res.body.meta?.threshold).toBe(50);

      // Positive control: an exact match among them is still found, and a close one too.
      const exact = await post('/lookup', { query: rows[123]!.sourceText, sourceLang: 'en', targetLang: 'vi' });
      expect((exact.body.data?.match as { entry: { targetText: string }; score: number }).entry.targetText).toBe('t123');
      const close = await post('/lookup', { query: `${'x'.repeat(1_980)}000000012X`, sourceLang: 'en', targetLang: 'vi' });
      expect((close.body.data?.match as { score: number }).score).toBeGreaterThanOrEqual(75);
    }, 20_000);

    it('writes stop at the per-site row cap, visibly', async () => {
      const env = { DEEPL_API_KEY: KEY, TM_MAX_ENTRIES_PER_SITE: '2' };
      const entry = (i: number) => ({ sourceLang: 'en', targetLang: 'vi', sourceText: `s${i}`, targetText: `t${i}` });
      expect((await post('', entry(1), { env })).status).toBe(201);
      expect((await post('', entry(2), { env })).status).toBe(201);
      const full = await post('', entry(3), { env });
      expect(full.status).toBe(409);
      expect(full.body.errors?.[0]?.code).toBe('TM_FULL');
    });

    it('context and provider labels are capped', async () => {
      const base = { sourceLang: 'en', targetLang: 'vi', sourceText: 'a', targetText: 'b' };
      expect((await post('', { ...base, context: 'c'.repeat(10_000) })).status).toBe(400);
      expect((await post('', { ...base, provider: 'p'.repeat(10_000) })).status).toBe(400);
      expect((await post('', { ...base, context: 'posts.title', provider: 'deepl' })).status).toBe(201);
    });
  });

  describe('A3: an item is sized against the budget before the first paid call', () => {
    it('a 400-text item fits the default per-member hour: batched into a few requests, all translated', async () => {
      const res = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(400) } });
      expect(res.status).toBe(200);
      expect(texts).toHaveLength(400);
      expect(requests).toBe(8);
      const body = res.body.data?.values as { body: { content: Array<{ content: Array<{ text: string }> }> } };
      expect(body.body.content[399]!.content[0]!.text).toBe('[VI] p399');
    });

    it('an item that does not fit what is left today is refused up front, with Retry-After, at no cost', async () => {
      // The site dimension on its own: no per-principal share (round 2 added one, 25% by default).
      const env = { DEEPL_API_KEY: KEY, MT_SITE_CHARS_PER_DAY: '1000', MT_PRINCIPAL_CHARS_PERCENT: '100' };
      expect((await post('/translate', { text: 'x'.repeat(900), from: 'en', to: 'vi' }, { env })).status).toBe(200);
      const before = requests;
      const res = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(5, 'p', 48) } }, { env });
      expect(res.status).toBe(429);
      expect(res.body.errors?.[0]?.code).toBe('MT_BUDGET_EXCEEDED');
      expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(requests - before).toBe(0);
    });

    it('an item larger than a whole window is refused up front, without Retry-After, at no cost', async () => {
      const env = { DEEPL_API_KEY: KEY, MT_PRINCIPAL_REQUESTS_PER_HOUR: '2' };
      const res = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(120) } }, { env });
      expect(res.status).toBe(429);
      expect(res.headers.get('retry-after')).toBeNull();
      expect(requests).toBe(0);
    });

    it('what was paid for is remembered: a repeat pays nothing, a retry after a failure pays only the rest', async () => {
      const first = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(30, 'r') } });
      expect(first.status).toBe(200);
      expect(requests).toBe(1);
      const again = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(30, 'r') } });
      expect(again.status).toBe(200);
      expect(requests).toBe(1);
      // Answered by the paid-result cache (round 2, A-B2), not translation memory.
      expect(again.body.data?.texts).toEqual({ memory: 0, provider: 30 });
      expect(again.body.data?.cached).toBe(30);

      // 60 new texts = two DeepL requests; the second fails.
      requests = 0;
      texts = [];
      failRequest = 2;
      const failed = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(60, 'f') } });
      expect(failed.status).toBe(502);
      failRequest = null;
      requests = 0;
      texts = [];
      const retry = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(60, 'f') } });
      expect(retry.status).toBe(200);
      expect(requests).toBe(1);
      expect(texts).toHaveLength(10);
    });

    it('the translate Flow operation does not pay again for unchanged text', async () => {
      let calls = 0;
      const providers = (): Map<string, MtProvider> => new Map([['llm', { name: 'llm', translate: async ({ text, to }) => { calls += 1; return `[${to}] ${text}`; } }]]);
      const ctx = { input: {}, steps: {}, env: { db, siteId: SITE, cache } };
      const first = await runTranslateNode(ctx, { collection: 'posts', itemId: 'mtrev_post', to: 'vi' }, providers());
      expect(first.branch).toBe('translated');
      expect(calls).toBe(4);
      const second = await runTranslateNode(ctx, { collection: 'posts', itemId: 'mtrev_post', to: 'vi' }, providers());
      expect(second.translations).toEqual(first.translations);
      expect(calls).toBe(4);
      // Kept in the paid-result cache, never in translation memory (round 2, A-B2).
      const remembered = await db.select().from(translationMemory).where(and(eq(translationMemory.siteId, SITE), eq(translationMemory.source, 'mt')));
      expect(remembered).toHaveLength(0);
    });
  });

  describe('A-B2: provider output stays out of translation memory', () => {
    const ROLE_MT_ONLY = 'mtrev_role_mt_only';
    const mtOnly = { userId: 'u_mtrev_mt_only', siteId: SITE, roles: [], roleId: ROLE_MT_ONLY };
    beforeAll(async () => {
      await db.insert(roles).values({ id: ROLE_MT_ONLY, siteId: SITE, name: 'MT only', adminAccess: false, appAccess: true });
      const [policy] = await db.insert(policies).values({ siteId: SITE, name: 'MT only', adminAccess: false, appAccess: true }).returning();
      await db.insert(permissionsTable).values([
        { siteId: SITE, policyId: policy!.id, collection: 'lumibase_translation_memory', action: 'read', fields: ['*'] },
        { siteId: SITE, policyId: policy!.id, collection: 'lumibase_machine_translation', action: 'create', fields: ['*'] },
      ]);
      await db.insert(rolePolicies).values({ roleId: ROLE_MT_ONLY, policyId: policy!.id, priority: 0 });
    });
    const tmRows = () => db.select().from(translationMemory).where(eq(translationMemory.siteId, SITE));
    const title = (body: Body) => (body.data?.values as { title?: string } | undefined)?.title;

    it('a near-identical text is translated afresh, never answered with the other price', async () => {
      const first = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { title: 'Price: $10 per month' } });
      expect(title(first.body)).toBe('[VI] Price: $10 per month');
      const second = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { title: 'Price: $90 per month' } });
      expect(title(second.body)).toBe('[VI] Price: $90 per month');
      expect(requests).toBe(2);
      const single = await post('/translate', { text: 'Price: $80 per month', from: 'en', to: 'vi' });
      expect((single.body.data as { text: string }).text).toBe('[VI] Price: $80 per month');
      expect(await tmRows()).toHaveLength(0);
    });

    it('a principal with only the MT grant writes nothing into translation memory', async () => {
      expect((await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(3, 'plant') } }, { auth: mtOnly })).status).toBe(200);
      expect((await post('/translate', { text: 'Plant me', from: 'en', to: 'vi' }, { auth: mtOnly })).status).toBe(200);
      expect(await tmRows()).toHaveLength(0);
      // ... and still may not write it directly.
      expect((await post('', { sourceLang: 'en', targetLang: 'vi', sourceText: 'a', targetText: 'b' }, { auth: mtOnly })).status).toBe(403);
    });

    it('provider output does not use up the memory row cap; people can still teach it', async () => {
      const env = { DEEPL_API_KEY: KEY, TM_MAX_ENTRIES_PER_SITE: '1' };
      expect((await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(5, 'cap') } }, { env })).status).toBe(200);
      expect((await post('', { sourceLang: 'en', targetLang: 'vi', sourceText: 'Learned', targetText: 'Đã học' }, { env })).status).toBe(201);
    });

    it('/tm/translate does not pay twice for the same text; a glossary change does', async () => {
      expect((await post('/translate', { text: 'Repeat me', from: 'en', to: 'vi' })).status).toBe(200);
      const again = await post('/translate', { text: 'Repeat me', from: 'en', to: 'vi' });
      expect((again.body.data as { cached?: boolean }).cached).toBe(true);
      expect(requests).toBe(1);
      await db.insert(glossary).values({ siteId: SITE, sourceLang: 'en', targetLang: 'vi', term: 'Repeat', translation: 'Lặp', rule: 'prefer' });
      try {
        expect((await post('/translate', { text: 'Repeat me', from: 'en', to: 'vi' })).status).toBe(200);
        expect(requests).toBe(2);
      } finally {
        await db.delete(glossary).where(eq(glossary.siteId, SITE));
      }
    });

    it('one empty answer in a DeepL batch fails that text only; the others are kept and not paid again', async () => {
      vi.stubGlobal('fetch', vi.fn(async (_url: string | URL, init?: RequestInit) => {
        requests += 1;
        const body = JSON.parse(String(init?.body)) as { text: string[]; target_lang: string };
        texts.push(...body.text);
        return new Response(JSON.stringify({ translations: body.text.map((text) => ({ text: text === 'e1' ? '' : `[${body.target_lang}] ${text}` })) }), { status: 200 });
      }));
      const first = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(3, 'e') } });
      expect(first.status).toBe(200);
      expect(first.body.data?.failed).toBe(1);
      const content = (first.body.data?.values as { body: { content: Array<{ content: Array<{ text: string }> }> } }).body.content;
      expect(content.map((p) => p.content[0]!.text)).toEqual(['[VI] e0', 'e1', '[VI] e2']);
      texts = [];
      const retry = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: doc(3, 'e') } });
      expect(retry.status).toBe(200);
      expect(texts).toEqual(['e1']);
    });
  });
});
