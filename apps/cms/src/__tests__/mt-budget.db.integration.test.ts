import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { collections, fields, permissions as permissionsTable, policies, rolePolicies, roles, settings, sites, translationMemory, type Database } from '@lumibase/database';
import { MemoryCacheProvider, type CacheProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { tmRouter } from '../routes/translation-memory';
import { newTmWorkBudget } from '../services/translation-memory';
import { matchTranslationMemory } from '../services/translation-memory-store';

/**
 * Machine-translation spend (security hardening, MT budget).
 *
 * DeepL (`DEEPL_API_KEY`) is an instance credential shared by every site. The
 * language-model provider is charged to the generation quota; DeepL calls are
 * charged to the per-site MT budget (`services/mt-quota.ts`): requests per
 * hour, characters per day, requests per principal per hour. Browser
 * credentials (publishable keys, frontend sessions) cannot reach `/tm` at all.
 *
 * Real PostgreSQL; every DeepL request is a stubbed `fetch` that counts calls.
 */

const SITE = 'mtq_site_a';
const OTHER = 'mtq_site_b';
const KEY = 'mtq-test-deepl-key';

type Body = { data?: never; errors?: Array<{ code: string; message: string }> };

/**
 * Every principal of this suite holds a real translator grant through this
 * role (`/tm` needs `lumibase_translation_memory` + `lumibase_machine_translation`
 * since the review hardening). The browser-credential tests keep it too: they
 * must be refused by their caller class, whatever they hold.
 */
const translatorRole = (site: string) => `mtq_translator_${site}`;

describe.skipIf(!hasDbIntegrationUrl)('MT budget on /api/v1/tm (real PostgreSQL, stubbed DeepL)', () => {
  let db: Database;
  let cache: CacheProvider;
  let calls: string[];

  const post = async (
    path: string,
    body: unknown,
    opts: { env?: Record<string, unknown>; auth?: Record<string, unknown>; site?: string; cache?: CacheProvider | null } = {},
  ) => {
    const a = new Hono<AppEnv>();
    const site = opts.site ?? SITE;
    a.use('*', async (c, next) => {
      c.set('db', db as never);
      c.set('siteId', site);
      const runtimeCache = opts.cache === null ? undefined : (opts.cache ?? cache);
      c.set('runtime', { cache: runtimeCache } as unknown as AppEnv['Variables']['runtime']);
      c.set('auth', { roleId: translatorRole(site), ...(opts.auth ?? { userId: 'u_mtq', siteId: site, roles: ['editor'] }) } as never);
      await next();
    });
    a.route('/api/v1/tm', tmRouter);
    const res = await a.request(
      `https://cms.example/api/v1/tm${path}`,
      { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
      (opts.env ?? { DEEPL_API_KEY: KEY }) as never,
    );
    return { status: res.status, headers: res.headers, body: (await res.json()) as Body };
  };

  beforeAll(async () => {
    db = await connectDbIntegration('mt-budget');
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
    for (const id of [SITE, OTHER]) {
      await db.insert(sites).values({ organizationId: org, id, name: id, defaultLanguage: 'en' });
      const [col] = await db.insert(collections).values({ siteId: id, name: 'posts' }).returning();
      await db.insert(fields).values([
        { siteId: id, collectionId: col!.id, name: 'title', type: 'string', interface: 'input', translatable: true },
        { siteId: id, collectionId: col!.id, name: 'body', type: 'json', interface: 'rich-text', translatable: true },
      ]);
      await db.insert(roles).values({ id: translatorRole(id), siteId: id, name: 'Translator', adminAccess: false, appAccess: true });
      const [policy] = await db.insert(policies).values({ siteId: id, name: 'Translator', adminAccess: false, appAccess: true }).returning();
      await db.insert(permissionsTable).values([
        { siteId: id, policyId: policy!.id, collection: 'lumibase_translation_memory', action: 'read', fields: ['*'] },
        { siteId: id, policyId: policy!.id, collection: 'lumibase_machine_translation', action: 'create', fields: ['*'] },
      ]);
      await db.insert(rolePolicies).values({ roleId: translatorRole(id), policyId: policy!.id, priority: 0 });
    }
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(sql`${sites.id} IN (${SITE}, ${OTHER})`);
  });
  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    calls = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: string | URL, init?: RequestInit) => {
        // DeepL takes a `text` array: one request may carry several texts (batching).
        const body = JSON.parse(String(init?.body)) as { text: string[]; target_lang: string };
        calls.push(...body.text);
        return new Response(JSON.stringify({ translations: body.text.map((text) => ({ text: `[${body.target_lang}] ${text}` })) }), { status: 200 });
      }),
    );
    await db.delete(settings).where(sql`${settings.siteId} IN (${SITE}, ${OTHER}) AND ${settings.key} = 'machineTranslation'`);
    await db.delete(translationMemory).where(sql`${translationMemory.siteId} IN (${SITE}, ${OTHER})`);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  describe('caller class', () => {
    it('refuses a frontend (subscriber) session before any provider call', async () => {
      const res = await post('/translate', { text: 'Hello', from: 'en', to: 'vi' }, {
        auth: { userId: 'u_sub', siteId: SITE, roles: ['member'], isFrontendUser: true, raw: { aud: 'frontend' } },
      });
      expect(res.status).toBe(403);
      expect(calls).toHaveLength(0);
    });

    it('refuses a publishable API key before any provider call', async () => {
      const res = await post('/translate', { text: 'Hello', from: 'en', to: 'vi' }, {
        auth: { type: 'api_key', apiKeyId: 'k_pub', siteId: SITE, roles: ['public'], apiKey: { prefix: 'lbk_pub_abcd', scope: 'site' } },
      });
      expect(res.status).toBe(403);
      expect(calls).toHaveLength(0);
      // Writes to the memory are refused too (storage, and what MT reuses).
      const upsert = await post('/', { sourceLang: 'en', targetLang: 'vi', sourceText: 'a', targetText: 'b' }, {
        auth: { type: 'api_key', apiKeyId: 'k_pub', siteId: SITE, roles: ['public'], apiKey: { prefix: 'lbk_pub_abcd', scope: 'site' } },
      });
      expect(upsert.status).toBe(403);
    });

    it('positive control: a Studio member and a secret API key still translate', async () => {
      expect((await post('/translate', { text: 'Hello', from: 'en', to: 'vi' })).status).toBe(200);
      const secret = await post('/translate', { text: 'World', from: 'en', to: 'vi' }, {
        auth: { type: 'api_key', apiKeyId: 'k_secret', siteId: SITE, roles: ['editor'], apiKey: { prefix: 'lbk_abcd', scope: 'site' } },
      });
      expect(secret.status).toBe(200);
      expect(calls).toEqual(['Hello', 'World']);
    });
  });

  describe('per-site DeepL budget', () => {
    it('stops calling DeepL once the site used its requests per hour', async () => {
      const env = { DEEPL_API_KEY: KEY, MT_SITE_REQUESTS_PER_HOUR: '3' };
      const statuses: number[] = [];
      for (let i = 0; i < 8; i++) statuses.push((await post('/translate', { text: `t${i}`, from: 'en', to: 'vi' }, { env })).status);
      expect(calls).toHaveLength(3);
      expect(statuses).toEqual([200, 200, 200, 429, 429, 429, 429, 429]);
      const refused = await post('/translate', { text: 'again', from: 'en', to: 'vi' }, { env });
      expect(refused.body.errors?.[0]?.code).toBe('MT_QUOTA_EXCEEDED');
      expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    });

    it('charges characters against the daily budget, and 0 is a kill switch', async () => {
      // The site dimension on its own: no per-principal share (round 2 added one, 25% by default).
      const env = { DEEPL_API_KEY: KEY, MT_SITE_CHARS_PER_DAY: '25', MT_PRINCIPAL_CHARS_PERCENT: '100' };
      expect((await post('/translate', { text: 'x'.repeat(20), from: 'en', to: 'vi' }, { env })).status).toBe(200);
      const over = await post('/translate', { text: 'y'.repeat(10), from: 'en', to: 'vi' }, { env });
      expect(over.status).toBe(429);
      expect(over.body.errors?.[0]?.code).toBe('MT_BUDGET_EXCEEDED');
      expect(calls).toHaveLength(1);

      calls = [];
      const off = await post('/translate', { text: 'z', from: 'en', to: 'vi' }, { env: { DEEPL_API_KEY: KEY, MT_SITE_CHARS_PER_DAY: '0' } });
      expect(off.status).toBe(429);
      expect(calls).toHaveLength(0);
    });

    it('one principal cannot spend the whole site budget', async () => {
      const env = { DEEPL_API_KEY: KEY, MT_PRINCIPAL_REQUESTS_PER_HOUR: '2' };
      for (let i = 0; i < 4; i++) await post('/translate', { text: `a${i}`, from: 'en', to: 'vi' }, { env });
      expect(calls).toHaveLength(2);
      const other = await post('/translate', { text: 'other member', from: 'en', to: 'vi' }, { env, auth: { userId: 'u_mtq_2', siteId: SITE, roles: ['editor'] } });
      expect(other.status).toBe(200);
      expect(calls).toHaveLength(3);
    });

    it('one principal cannot spend the whole daily character budget (round 2)', async () => {
      const env = { DEEPL_API_KEY: KEY, MT_SITE_CHARS_PER_DAY: '100' };
      // 50% of 100 characters per user or API key per day by default (round 3).
      expect((await post('/translate', { text: 'x'.repeat(40), from: 'en', to: 'vi' }, { env })).status).toBe(200);
      const over = await post('/translate', { text: 'y'.repeat(20), from: 'en', to: 'vi' }, { env });
      expect(over.status).toBe(429);
      expect(over.body.errors?.[0]?.code).toBe('MT_PRINCIPAL_QUOTA_EXCEEDED');
      expect(Number(over.headers.get('retry-after'))).toBeGreaterThan(0);
      expect(calls).toHaveLength(1);
      // Another member still has their share of the site's characters.
      const other = await post('/translate', { text: 'z'.repeat(40), from: 'en', to: 'vi' }, { env, auth: { userId: 'u_mtq_chars', siteId: SITE, roles: ['editor'] } });
      expect(other.status).toBe(200);
      expect(calls).toHaveLength(2);
    });

    it('one job over the principal share but within the site budget is 429 with Retry-After; over the site budget, without (round 3)', async () => {
      const env = { DEEPL_API_KEY: KEY, MT_SITE_CHARS_PER_DAY: '100' };
      const share = await post('/translate', { text: 'x'.repeat(60), from: 'en', to: 'vi' }, { env });
      expect(share.status).toBe(429);
      expect(share.body.errors?.[0]?.code).toBe('MT_PRINCIPAL_QUOTA_EXCEEDED');
      expect(Number(share.headers.get('retry-after'))).toBeGreaterThan(0);
      const site = await post('/translate', { text: 'x'.repeat(101), from: 'en', to: 'vi' }, { env });
      expect(site.status).toBe(429);
      expect(site.body.errors?.[0]?.code).toBe('MT_BUDGET_EXCEEDED');
      expect(site.headers.get('retry-after')).toBeNull();
      expect(calls).toHaveLength(0);
      // Positive control: the share itself still fits.
      expect((await post('/translate', { text: 'x'.repeat(50), from: 'en', to: 'vi' }, { env })).status).toBe(200);
    });

    it('a site setting tightens the platform ceiling and can never raise it', async () => {
      const env = { DEEPL_API_KEY: KEY, MT_SITE_REQUESTS_PER_HOUR: '4' };
      await db.insert(settings).values({ siteId: SITE, key: 'machineTranslation', value: { requestsPerHour: 1 } });
      for (let i = 0; i < 3; i++) await post('/translate', { text: `s${i}`, from: 'en', to: 'vi' }, { env });
      expect(calls).toHaveLength(1);

      calls = [];
      await db.insert(settings).values({ siteId: OTHER, key: 'machineTranslation', value: { requestsPerHour: 1_000_000 } });
      for (let i = 0; i < 6; i++) await post('/translate', { text: `o${i}`, from: 'en', to: 'vi' }, { env, site: OTHER, auth: { userId: 'u_mtq', siteId: OTHER, roles: ['editor'] } });
      expect(calls).toHaveLength(4);
    });

    it('isolates tenants: one site exhausting its budget leaves the other untouched', async () => {
      const env = { DEEPL_API_KEY: KEY, MT_SITE_REQUESTS_PER_HOUR: '2' };
      for (let i = 0; i < 5; i++) await post('/translate', { text: `a${i}`, from: 'en', to: 'vi' }, { env });
      const b = await post('/translate', { text: 'b', from: 'en', to: 'vi' }, { env, site: OTHER, auth: { userId: 'u_mtq', siteId: OTHER, roles: ['editor'] } });
      expect(b.status).toBe(200);
      expect(calls).toEqual(['a0', 'a1', 'b']);
    });

    it('holds under a concurrent burst', async () => {
      const env = { DEEPL_API_KEY: KEY, MT_SITE_REQUESTS_PER_HOUR: '5' };
      const results = await Promise.all(
        Array.from({ length: 30 }, (_, i) => post('/translate', { text: `burst${i}`, from: 'en', to: 'vi' }, { env, auth: { userId: `u_burst_${i}`, siteId: SITE, roles: ['editor'] } })),
      );
      expect(calls).toHaveLength(5);
      expect(results.filter((r) => r.status === 200)).toHaveLength(5);
      expect(results.filter((r) => r.status === 429)).toHaveLength(25);
    });

    it('fails closed when the counter is unavailable', async () => {
      const res = await post('/translate', { text: 'Hello', from: 'en', to: 'vi' }, { cache: null });
      expect(res.status).toBe(503);
      expect(res.body.errors?.[0]?.code).toBe('MT_QUOTA_UNAVAILABLE');
      expect(calls).toHaveLength(0);

      const broken: CacheProvider = { ...new MemoryCacheProvider(), increment: async () => { throw new Error('redis down'); } } as never;
      const res2 = await post('/translate', { text: 'Hello', from: 'en', to: 'vi' }, { cache: broken });
      expect(res2.status).toBe(503);
      expect(calls).toHaveLength(0);
    });

    it('a translation-memory hit is free', async () => {
      await db.insert(translationMemory).values({ siteId: SITE, sourceLang: 'en', targetLang: 'vi', sourceText: 'Known', targetText: 'Đã biết' });
      const env = { DEEPL_API_KEY: KEY, MT_SITE_REQUESTS_PER_HOUR: '0' };
      const res = await post('/translate', { text: 'Known', from: 'en', to: 'vi' }, { env });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(0);
    });
  });

  describe('request size', () => {
    it('refuses an over-long text before calling the provider', async () => {
      const res = await post('/translate', { text: 'x'.repeat(200_000), from: 'en', to: 'vi' });
      expect(res.status).toBe(400);
      expect(calls).toHaveLength(0);
    });

    it('refuses an item whose rich text fans out into too many provider calls, before the first one', async () => {
      const nodes = Array.from({ length: 2_000 }, (_, i) => ({ type: 'paragraph', content: [{ type: 'text', text: `p${i}` }] }));
      const res = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { body: { type: 'doc', content: nodes } } });
      expect(res.status).toBe(413);
      expect(res.body.errors?.[0]?.code).toBe('MT_REQUEST_TOO_LARGE');
      expect(calls).toHaveLength(0);
    });

    it('positive control: an ordinary item still translates every text node', async () => {
      const nodes = Array.from({ length: 20 }, (_, i) => ({ type: 'paragraph', content: [{ type: 'text', text: `p${i}` }] }));
      const res = await post('/translate-item', { collection: 'posts', from: 'en', to: 'vi', values: { title: 'T', body: { type: 'doc', content: nodes } } });
      expect(res.status).toBe(200);
      expect(calls).toHaveLength(21);
    });

    it('fuzzy translation-memory matching does not do quadratic work on long texts', async () => {
      const long = 'a'.repeat(6_000);
      await db.insert(translationMemory).values({ siteId: SITE, sourceLang: 'en', targetLang: 'vi', sourceText: `${long}b`, targetText: 'x' });
      const res = await post('/lookup', { query: `${long}c`, sourceLang: 'en', targetLang: 'vi' });
      expect(res.status).toBe(200);
      // Beyond the fuzzy-match length only an exact match counts.
      expect((res.body.data as unknown as { match: unknown }).match).toBeNull();
      // Counted, not timed (round 2): no edit distance at all past the fuzzy length.
      const budget = newTmWorkBudget();
      await matchTranslationMemory(db, { siteId: SITE, from: 'en', to: 'vi', texts: [`${long}c`], budget });
      expect(budget.comparisons).toBe(0);
      // Exact matches of long texts still hit.
      const exact = await post('/lookup', { query: `${long}b`, sourceLang: 'en', targetLang: 'vi' });
      expect((exact.body.data as unknown as { match: { score: number } }).match.score).toBe(100);
    });
  });
});

