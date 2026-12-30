import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  apiKeyPolicies, apiKeys, collections, fields, items, permissions, policies, rolePolicies, roles, settings, sites, userSites, users, type Database,
} from '@lumibase/database';
import { MemoryCacheProvider, searchIndexName, type SearchOptions, type SearchProvider } from '@lumibase/runtime';
import type { AppEnv } from '../env';
import { withAuth } from '../middleware/auth';
import { withTenant } from '../middleware/tenant';
import { itemsRouter } from '../routes/items';
import { searchRouter } from '../routes/search';
import { itemServiceForSystem } from '../services/item-service-factory';
import { PermissionService } from '../services/permission-service';
import { connectDbIntegration, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * Search and `GET /items` answer the same caller with the same items (E16).
 * Real sign-in, tenant and permission chain; the control of every case is the
 * items route with the same credential.
 */

const SITE = 'site_e16_callers';
const SECRET = 'search-callers-test-signing-key';
const ANN = 'usr_e16_ann';
const BOB = 'usr_e16_bob';
const POLICY = 'pol_e16_read';

type Doc = Record<string, unknown>;

class MemorySearch implements SearchProvider {
  readonly docs = new Map<string, Map<string, Doc>>();
  readonly searched: string[] = [];
  failDelete = false;
  numericIds = false;
  of(index: string) {
    let docs = this.docs.get(index);
    if (!docs) this.docs.set(index, (docs = new Map()));
    return docs;
  }
  async index(index: string, documents: Doc[]) {
    for (const doc of documents) this.of(index).set(String(doc.id), structuredClone(doc));
  }
  async delete(index: string, ids: string[]) {
    if (this.failDelete) throw new Error('delete refused');
    for (const id of ids) this.of(index).delete(id);
  }
  async search<T = Doc>(index: string, query: string, options: SearchOptions = {}) {
    if (query) this.searched.push(index);
    const all = options.filter ? [] : [...this.of(index).values()];
    const hits = all.slice(options.offset ?? 0).slice(0, options.limit ?? 20).map((doc) => ({ ...doc, ...(this.numericIds ? { id: Number(doc.id) } : {}) }));
    return { hits: hits as T[], totalHits: all.length, processingTimeMs: 0 };
  }
  async getIndex(index: string) {
    return { numberOfDocuments: this.of(index).size };
  }
  async configureIndex() {}
}

describe.skipIf(!hasDbIntegrationUrl)('search answers a caller like the items API (real PostgreSQL)', () => {
  let db: Database;
  let search: MemorySearch;
  let cache: MemoryCacheProvider;
  let app: Hono<AppEnv>;
  let posts: string;
  let run = 0;

  type Credential = string | null;
  const get = async (credential: Credential, path: string) => {
    const res = await app.request(
      path,
      { headers: { 'X-Lumi-Site': SITE, ...(credential ? { authorization: `Bearer ${credential}` } : {}) } },
      { JWT_SECRET: SECRET, LUMIBASE_ENV: 'development' } as never,
    );
    return { status: res.status, body: (await res.json()) as { data?: Doc[]; meta?: Doc } };
  };
  const ids = (body: { data?: Doc[] }) => (body.data ?? []).map((row) => String(row.id)).sort();
  /** One collection, all collections and the items route give this caller `expected`. */
  const expectSame = async (credential: Credential, expected: string[]) => {
    const listed = await get(credential, '/api/v1/items/posts?limit=200');
    expect(listed.status).toBe(200);
    expect(ids(listed.body)).toEqual([...expected].sort());
    for (const scope of ['&collection=posts', '']) {
      const found = await get(credential, `/api/v1/search?q=x&limit=200${scope}`);
      expect(found.status).toBe(200);
      expect(ids(found.body)).toEqual([...expected].sort());
    }
  };
  /** What the caller may read in `posts`; `null` takes the right away. */
  const allow = async (rule: Doc | null, over: Doc = {}) => {
    await db.delete(permissions).where(eq(permissions.policyId, POLICY));
    if (rule) await db.insert(permissions).values({ siteId: SITE, policyId: POLICY, collection: 'posts', action: 'read', permissions: rule, ...over });
    await PermissionService.bumpVersion(cache, SITE);
  };
  const session = (userId: string) =>
    new SignJWT({ userId, siteId: SITE, tokenVersion: 0 })
      .setProtectedHeader({ alg: 'HS256' }).setAudience('frontend').setIssuedAt().setExpirationTime('1h')
      .sign(new TextEncoder().encode(SECRET));
  const apiKey = async (withPolicy: boolean) => {
    const token = `lbk_${crypto.randomUUID()}`;
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token));
    const [row] = await db.insert(apiKeys)
      .values({ siteId: SITE, name: token, prefix: 'lbk_', tokenHash: Buffer.from(digest).toString('hex') }).returning({ id: apiKeys.id });
    if (withPolicy) await db.insert(apiKeyPolicies).values({ siteId: SITE, apiKeyId: row!.id, policyId: POLICY, priority: 0 });
    return token;
  };
  const writer = () => itemServiceForSystem({ db, siteId: SITE, search }, 'background-worker');
  const create = async (data: Doc = {}, over: Doc = {}) =>
    ((await writer().create('posts', { data: { title: 'x', ...data }, status: 'published', ...over })) as { id: string }).id;

  beforeAll(async () => {
    db = await connectDbIntegration('search-callers');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache, search } as never);
      await next();
    });
    app.use('*', withTenant(), withAuth());
    app.route('/api/v1/items', itemsRouter);
    app.route('/api/v1/search', searchRouter);
  });
  const clean = async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(inArray(users.id, [ANN, BOB]));
  };
  beforeEach(async () => {
    search = new MemorySearch();
    cache = new MemoryCacheProvider();
    // The process keeps compiled permissions by version: never reuse one of an earlier test.
    run += 1;
    for (let i = 0; i < run * 10; i++) await PermissionService.bumpVersion(cache, SITE);
    await clean();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE,
    });
    const [col] = await db.insert(collections).values({ siteId: SITE, name: 'posts' }).returning();
    posts = col!.id;
    await db.insert(fields).values([
      ...['title', 'author'].map((name) => ({ siteId: SITE, collectionId: posts, name, type: 'string', interface: 'input' })),
      { siteId: SITE, collectionId: posts, name: 'priority', type: 'integer', interface: 'input' },
      { siteId: SITE, collectionId: posts, name: 'featured', type: 'boolean', interface: 'toggle' },
      { siteId: SITE, collectionId: posts, name: 'day', type: 'timestamp', interface: 'datetime' },
    ]);
    await db.insert(policies).values({ id: POLICY, siteId: SITE, name: 'Read', key: POLICY, adminAccess: false, appAccess: false });
    await db.insert(roles).values([
      { id: 'role_e16_public', siteId: SITE, name: 'Public', key: 'public', systemKey: 'public', adminAccess: false, appAccess: false },
      { id: 'role_e16_reader', siteId: SITE, name: 'Reader', key: 'reader', adminAccess: false, appAccess: false },
    ]);
    await db.insert(rolePolicies).values([{ roleId: 'role_e16_public', policyId: POLICY }, { roleId: 'role_e16_reader', policyId: POLICY }]);
    for (const id of [ANN, BOB]) {
      await db.insert(users).values({ id, email: `${id}@example.test`, status: 'active' });
      await db.insert(userSites).values({ userId: id, siteId: SITE, roleId: 'role_e16_reader' });
    }
  });
  afterAll(async () => {
    if (db) await clean();
  });

  it('anonymous visitors, API keys and end users, each with their own credential', async () => {
    const red = await create({ author: 'red' });
    const blue = await create({ author: 'blue' });
    await allow({ author: { _eq: 'red' } });
    const callers = [null, await apiKey(true), await session(ANN)];
    for (const caller of callers) await expectSame(caller, [red]);
    await allow({});
    for (const caller of callers) await expectSame(caller, [red, blue]);
  });

  it('an API key without a policy finds nothing', async () => {
    await create();
    await allow({});
    const key = await apiKey(false);
    expect((await get(key, '/api/v1/items/posts')).status).toBe(403);
    expect((await get(key, '/api/v1/search?q=x&collection=posts')).status).toBe(403);
    expect(await get(key, '/api/v1/search?q=x')).toMatchObject({ status: 200, body: { data: [], meta: { collections: [], totalHits: 0 } } });
    expect(search.searched).toEqual([]);
  });

  it('a right that was taken away', async () => {
    const all = [await create(), await create()];
    await allow({});
    const caller = await session(ANN);
    await expectSame(caller, all);
    await allow(null);
    expect((await get(caller, '/api/v1/search?q=x&collection=posts')).status).toBe(403);
    const { body } = await get(caller, '/api/v1/search?q=x');
    expect(body).toMatchObject({ data: [], meta: { collections: [], totalHits: 0 } });
    expect(body.meta).not.toHaveProperty('failedCollections');
  });

  it('a rule on the current user', async () => {
    const own = { [ANN]: await create({ author: ANN }), [BOB]: await create({ author: BOB }) };
    await allow({ author: { _eq: '$CURRENT_USER' } });
    await expectSame(await session(ANN), [own[ANN]!]);
    await expectSame(await session(BOB), [own[BOB]!]);
    await expectSame(null, []);
  });

  it('a rule on the current time', async () => {
    const past = await create({ day: '2020-01-01T00:00:00.000Z' });
    await create({ day: '2999-01-01T00:00:00.000Z' });
    await allow({ day: { _lte: '$NOW' } });
    await expectSame(await session(ANN), [past]);
  });

  it.each([
    [{ priority: { _eq: 3 } }],
    [{ priority: { _gt: 2 } }],
    [{ featured: { _eq: true } }],
  ])('a rule on a typed value: %j', async (rule) => {
    const match = await create({ priority: 3, featured: true });
    await create({ priority: 1, featured: false });
    await create();
    await allow(rule);
    await expectSame(await session(ANN), [match]);
  });

  it('publication dates count exactly as they do for the items API', async () => {
    const hour = 3_600_000;
    const at = (offset: number) => new Date(Date.now() + offset);
    await allow({});
    const current = await create();
    const ended = await create();
    const coming = await create();
    await db.update(items).set({ publishAt: at(-2 * hour), unpublishAt: at(-hour) }).where(eq(items.id, ended));
    await db.update(items).set({ publishAt: at(hour) }).where(eq(items.id, coming));
    for (const caller of [null, await session(ANN)]) {
      const listed = ids((await get(caller, '/api/v1/items/posts?limit=200')).body);
      expect(listed).toContain(current);
      await expectSame(caller, listed);
    }
  });

  it('a deleted branch of a tree whose documents could not be removed', async () => {
    await db.update(collections).set({ meta: { tree: { enabled: true, onDelete: 'cascade' } } }).where(eq(collections.id, posts));
    const parent = await create();
    const child = await create({}, { parentId: parent });
    const kept = await create();
    await allow({});
    const caller = await session(ANN);
    await expectSame(caller, [parent, child, kept]);
    search.failDelete = true;
    await writer().softDelete('posts', parent);
    expect(search.of(searchIndexName(SITE, 'posts')).size).toBe(3);
    await expectSame(caller, [kept]);
  });

  it('a full page of 200 hits, and no larger one', async () => {
    const all = Array.from({ length: 200 }, (_, i) => `item-${i}`);
    await db.insert(items).values(all.map((id) => ({ id, siteId: SITE, collectionId: posts, status: 'published', data: { title: 'x' } })));
    await search.index(searchIndexName(SITE, 'posts'), all.map((id) => ({ id, title: 'x' })));
    await allow({});
    await expectSame(await session(ANN), all);
    expect((await get(null, '/api/v1/search?q=x&collection=posts&limit=201')).status).toBe(400);
  });

  it('checks 200 hits with as many queries as one hit', async () => {
    const all = Array.from({ length: 200 }, (_, i) => `item-${i}`);
    await db.insert(items).values(all.map((id) => ({ id, siteId: SITE, collectionId: posts, status: 'published', data: { title: 'x' } })));
    await search.index(searchIndexName(SITE, 'posts'), all.map((id) => ({ id, title: 'x' })));
    await allow({});
    const queries = async (limit: number) => {
      const select = vi.spyOn(db, 'select');
      const { body } = await get(null, `/api/v1/search?q=x&collection=posts&limit=${limit}`);
      expect(body.data).toHaveLength(limit);
      const count = select.mock.calls.length;
      select.mockRestore();
      return count;
    };
    await queries(1); // fills the caches
    const one = await queries(1);
    expect(one).toBeGreaterThan(0);
    expect(await queries(200)).toBe(one);
  });

  it('an id the engine returns as a number', async () => {
    await db.insert(items).values([{ id: '1001', siteId: SITE, collectionId: posts, status: 'published', data: { title: 'x' } }]);
    await search.index(searchIndexName(SITE, 'posts'), [{ id: '1001', title: 'x' }, { id: '1002', title: 'x' }]);
    search.numericIds = true;
    await allow({});
    await expectSame(await session(ANN), ['1001']);
  });

  it('more readable collections than one search covers', async () => {
    const more = Array.from({ length: 20 }, (_, i) => `more_${i}`);
    await db.insert(collections).values(more.map((name) => ({ siteId: SITE, name })));
    await db.insert(permissions).values(['posts', ...more].map((collection) => ({ siteId: SITE, policyId: POLICY, collection, action: 'read', permissions: {} })));
    const { body } = await get(await session(ANN), '/api/v1/search?q=x');
    expect(body.meta).toMatchObject({ truncated: true });
    expect(body.meta!.collections).toHaveLength(20);
    expect(new Set(search.searched).size).toBe(20);
  });

  it('across collections in a language', async () => {
    await db.insert(settings).values({
      siteId: SITE, key: 'locales',
      value: { version: 1, languages: [{ code: 'en', name: 'en', direction: 'ltr', enabled: true, fallback: [] }], supported: ['en'] },
    });
    await db.update(fields).set({ translatable: true }).where(sql`site_id = ${SITE} AND name = 'title'`);
    const red = await create({ title: { en: 'x' }, author: 'red' });
    await create({ title: { en: 'x' }, author: 'blue' });
    await allow({ author: { _eq: 'red' } });
    const { body } = await get(await session(ANN), '/api/v1/search?q=x&locale=en');
    expect(body.data).toMatchObject([{ id: red, title: 'x' }]);
    expect(body.meta).toMatchObject({ locale: 'en', totalHits: 1 });
  });
});
