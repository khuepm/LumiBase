import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { graphql } from 'graphql';
import { and, desc, eq, sql } from 'drizzle-orm';
import { collections, fields, items, permissions, policies, revisions, settings, sites, userPolicies, users, type Database } from '@lumibase/database';
import type { AppEnv } from '../env';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';
import { buildGraphQLContext } from '../graphql/context';
import { buildSiteSchema } from '../graphql/schema-builder';
import { itemsRouter } from '../routes/items';
import { policiesRouter } from '../routes/policies';
import { AISecureHarness } from '../services/ai-harness';
import { itemServiceForRequest } from '../services/item-service-factory';

/**
 * Per-language write permissions and translation status (#1164 LM12): a
 * translator limited to Vietnamese, through REST, GraphQL and the MCP tool.
 */

const SITE = 'site_lm12';
const USER = 'user_lm12_translator';
const POLICY = 'policy_lm12_translator';
const ITEM = 'lm12_post';

describe.skipIf(!hasDbIntegrationUrl)('per-language permissions and translation status (real PostgreSQL)', () => {
  let db: Database;

  /** The app as the translator sees it; `run` gets the request context of the same principal. */
  const app = (run?: (c: import('hono').Context<AppEnv>) => Promise<unknown>) => {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      c.set('db', db as never);
      c.set('siteId', SITE);
      c.set('auth', { userId: USER, roles: [], raw: {} } as unknown as AppEnv['Variables']['auth']);
      c.set('runtime', { cache: undefined, search: undefined, queue: undefined } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.route('/api/v1/items', itemsRouter);
    a.route('/api/v1/policies', policiesRouter);
    if (run) a.get('/run', async (c) => c.json({ out: await run(c) }));
    return a;
  };
  const rest = async (method: string, path: string, body?: unknown) => {
    const res = await app().request(`/api/v1${path}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }, {} as never);
    return { status: res.status, body: (await res.json()) as { data: never; errors?: Array<{ code: string; message: string; issues?: Array<Record<string, string>> }> } };
  };
  const inContext = async <T,>(run: (c: import('hono').Context<AppEnv>) => Promise<T>): Promise<T> =>
    ((await (await app(run).request('/run', undefined, {} as never)).json()) as { out: T }).out;
  const stored = async () => {
    const [row] = await db.select().from(items).where(and(eq(items.siteId, SITE), eq(items.id, ITEM)));
    return row!;
  };
  const grant = async (action: string, locales: string[] | null) =>
    db.insert(permissions).values({ siteId: SITE, policyId: POLICY, collection: 'posts', action, fields: ['*'], locales });

  beforeAll(async () => {
    db = await connectDbIntegration('language-permissions');
  });
  const cleanup = async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(eq(users.id, USER));
  };
  beforeEach(async () => {
    await cleanup();
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE, defaultLanguage: 'en' });
    const language = (code: string) => ({ code, name: code, direction: 'ltr', enabled: true, fallback: [] });
    await db.insert(settings).values({
      siteId: SITE,
      key: 'locales',
      value: { version: 1, languages: [language('en'), language('vi'), language('fr')], supported: ['en', 'vi', 'fr'] },
    });
    const [col] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
    await db.insert(fields).values([
      { siteId: SITE, collectionId: col!.id, name: 'title', type: 'string', interface: 'input', translatable: true },
      { siteId: SITE, collectionId: col!.id, name: 'summary', type: 'string', interface: 'input', translatable: true },
      { siteId: SITE, collectionId: col!.id, name: 'sku', type: 'string', interface: 'input' },
    ]);
    await db.insert(items).values({
      siteId: SITE,
      id: ITEM,
      collectionId: col!.id,
      status: 'draft',
      data: { title: { en: 'Hello', vi: 'Xin chào' }, summary: { en: 'Text' }, sku: 'A-1' },
      translationStatus: { title: { vi: 'approved' } },
    });
    await db.insert(users).values({ id: USER, email: 'translator-lm12@example.test' });
    await db.insert(policies).values({ id: POLICY, siteId: SITE, name: POLICY, adminAccess: false });
    await db.insert(userPolicies).values({ userId: USER, siteId: SITE, policyId: POLICY });
    await grant('read', null);
    await grant('update', ['vi']);
    await grant('create', ['vi']);
  });
  afterAll(async () => {
    if (db) await cleanup();
  });

  describe('REST', () => {
    it('lets the translator write the assigned language and read every language', async () => {
      const res = await rest('PATCH', `/items/posts/${ITEM}`, { data: { title: { en: 'Hello', vi: 'Chào bạn' }, summary: { en: 'Text', vi: 'Văn bản' } } });
      expect(res.status).toBe(200);
      const row = await stored();
      expect(row.data).toMatchObject({ title: { en: 'Hello', vi: 'Chào bạn' }, summary: { en: 'Text', vi: 'Văn bản' } });
      // The changed Vietnamese title lost its approval.
      expect(row.translationStatus).toEqual({});
      const read = await rest('GET', `/items/posts/${ITEM}`);
      expect((read.body.data as { data: { title: Record<string, string> } }).data.title.en).toBe('Hello');
      // The revision records which languages changed.
      const [revision] = await db.select().from(revisions).where(and(eq(revisions.siteId, SITE), eq(revisions.itemId, ITEM))).orderBy(desc(revisions.createdAt)).limit(1);
      expect((revision!.delta as { locales?: string[] }).locales).toEqual(['vi']);
    });

    it('rejects a write to a language that is not assigned, names it, and changes nothing', async () => {
      const res = await rest('PATCH', `/items/posts/${ITEM}`, { data: { title: { en: 'Changed', vi: 'Chào bạn' } } });
      expect(res.status).toBe(403);
      expect(res.body.errors?.[0]).toMatchObject({ code: 'LOCALE_FORBIDDEN' });
      expect(res.body.errors?.[0]?.issues).toEqual([expect.objectContaining({ field: 'title', locale: 'en', code: 'LOCALE_FORBIDDEN' })]);
      expect((await stored()).data).toMatchObject({ title: { en: 'Hello', vi: 'Xin chào' } });
      // Removing another language's value is a write to that language too.
      // A PATCH merges language maps, so removing one is `null` for it.
      expect((await rest('PATCH', `/items/posts/${ITEM}`, { data: { summary: { en: null } } })).status).toBe(403);
      // An empty map names no language, so it changes nothing.
      expect((await rest('PATCH', `/items/posts/${ITEM}`, { data: { summary: {} } })).status).toBe(200);
      expect((await stored()).data).toMatchObject({ title: { en: 'Hello', vi: 'Xin chào' } });
      // Sending the other languages back unchanged is not a write to them.
      expect((await rest('PATCH', `/items/posts/${ITEM}`, { data: { title: { en: 'Hello', vi: 'Xin chào' } } })).status).toBe(200);
    });

    it('applies the limit to create and bulk create', async () => {
      expect((await rest('POST', '/items/posts', { data: { title: { en: 'New' } } })).status).toBe(403);
      expect((await rest('POST', '/items/posts', { data: { title: { vi: 'Mới' }, sku: 'B-2' } })).status).toBe(201);
      const bulk = await rest('POST', '/items/posts/bulk', { op: 'create', items: [{ title: { fr: 'Nouveau' } }] });
      expect(bulk.status).toBe(403);
      const update = await rest('POST', '/items/posts/bulk', { op: 'update', items: [{ id: ITEM, title: { en: 'Changed', vi: 'Xin chào' } }] });
      expect(JSON.stringify(update.body)).toContain('LOCALE_FORBIDDEN');
      expect((await stored()).data).toMatchObject({ title: { en: 'Hello' } });
    });

    it('a second grant without a language limit lifts the limit', async () => {
      // Grants add up across policies.
      await db.insert(policies).values({ id: `${POLICY}_all`, siteId: SITE, name: `${POLICY}_all`, adminAccess: false });
      await db.insert(userPolicies).values({ userId: USER, siteId: SITE, policyId: `${POLICY}_all` });
      await db.insert(permissions).values({ siteId: SITE, policyId: `${POLICY}_all`, collection: 'posts', action: 'update', fields: ['*'] });
      expect((await rest('PATCH', `/items/posts/${ITEM}`, { data: { title: { en: 'Changed' } } })).status).toBe(200);
    });
  });

  it('GraphQL rejects a write to an unassigned language', async () => {
    const result = await inContext(async (c) => {
      const ctx = buildGraphQLContext(c);
      const schema = await buildSiteSchema(ctx.schema);
      const run = (title: string) =>
        graphql({ schema, source: `mutation { update_posts(id: "${ITEM}", data: { title: ${title} }) { id } }`, contextValue: ctx });
      const refused = await run('{ en: "Changed", vi: "Xin chào" }');
      const allowed = await run('{ en: "Hello", vi: "Chào" }');
      return { code: refused.errors?.[0]?.extensions?.code, status: refused.errors?.[0]?.extensions?.status, allowedErrors: allowed.errors?.length ?? 0 };
    });
    expect(result).toEqual({ code: 'LOCALE_FORBIDDEN', status: 403, allowedErrors: 0 });
    expect((await stored()).data).toMatchObject({ title: { en: 'Hello', vi: 'Chào' } });
  });

  it('the MCP updateItem tool rejects a write to an unassigned language', async () => {
    const out = await inContext(async (c) => {
      // Built as `routes/mcp.ts` builds it: the request-scoped item service.
      const harness = new AISecureHarness({ db, siteId: SITE, itemService: itemServiceForRequest(c) });
      const refused = await harness.execute('updateItem', { collection: 'posts', id: ITEM, data: { title: { en: 'Changed', vi: 'Xin chào' } } }, ['items:update', 'items:read']);
      const allowed = await harness.execute('updateItem', { collection: 'posts', id: ITEM, data: { title: { en: 'Hello', vi: 'Chào' } } }, ['items:update', 'items:read']);
      return { refused: JSON.stringify(refused), allowed: (allowed as { status: string }).status };
    });
    expect(JSON.parse(out.refused)).toMatchObject({ status: 'denied' });
    expect(out.refused).toContain('You may not write the language \\"en\\"');
    expect(out.allowed).toBe('executed');
    expect((await stored()).data).toMatchObject({ title: { en: 'Hello', vi: 'Chào' } });
  });

  describe('translation status', () => {
    type Status = { fields: Record<string, Record<string, string>>; languages: Record<string, string>; writableLanguages: string[] | null };

    it('reports missing, draft and stored statuses, and the languages the caller may write', async () => {
      const res = await rest('GET', `/items/posts/${ITEM}/translation-status`);
      expect(res.status).toBe(200);
      expect(res.body.data as Status).toEqual({
        fields: { title: { en: 'draft', vi: 'approved', fr: 'missing' }, summary: { en: 'draft', vi: 'missing', fr: 'missing' } },
        languages: { en: 'draft', vi: 'approved', fr: 'missing' },
        writableLanguages: ['vi'],
      });
    });

    it('marks the values of one language, only where a value exists and only in a writable language', async () => {
      const review = await rest('PATCH', `/items/posts/${ITEM}/translation-status`, { language: 'vi', status: 'review' });
      expect(review.status).toBe(200);
      expect((review.body.data as Status).fields).toMatchObject({ title: { vi: 'review' }, summary: { vi: 'missing' } });
      expect((await stored()).translationStatus).toEqual({ title: { vi: 'review' } });
      expect((await rest('PATCH', `/items/posts/${ITEM}/translation-status`, { language: 'en', status: 'approved' })).status).toBe(403);
      expect((await rest('PATCH', `/items/posts/${ITEM}/translation-status`, { language: 'ja', status: 'approved' })).status).toBe(400);
      expect((await rest('PATCH', `/items/posts/${ITEM}/translation-status`, { language: 'vi', status: 'missing' })).status).toBe(400);
    });

    it('a read with translations=approved treats everything else as missing', async () => {
      const approved = await rest('GET', `/items/posts/${ITEM}?locale=vi&translations=approved`);
      expect((approved.body.data as { data: Record<string, unknown> }).data).toMatchObject({ title: 'Xin chào', summary: null, sku: 'A-1' });
      const all = await rest('GET', `/items/posts/${ITEM}?locale=vi`);
      expect((all.body.data as { data: Record<string, unknown> }).data).toMatchObject({ title: 'Xin chào', summary: 'Text' });
      expect((await rest('GET', `/items/posts/${ITEM}?translations=approved`)).status).toBe(400);
    });
  });

  it('the policy API stores and clears the language limit', async () => {
    await db.update(policies).set({ adminAccess: true }).where(eq(policies.id, POLICY));
    const created = await rest('POST', `/policies/${POLICY}/permissions`, { collection: 'pages', action: 'update', locales: ['vi', 'fr'] });
    expect(created.status).toBe(201);
    const id = (created.body.data as { id: string; locales: string[] }).id;
    expect((created.body.data as { locales: string[] }).locales).toEqual(['vi', 'fr']);
    const cleared = await rest('PATCH', `/policies/${POLICY}/permissions/${id}`, { locales: null });
    expect(cleared.status).toBe(200);
    expect((cleared.body.data as { locales: string[] | null }).locales).toBeNull();
  });
});
