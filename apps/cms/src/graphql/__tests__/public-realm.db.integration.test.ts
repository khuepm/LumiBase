import { MemoryCacheProvider } from '@lumibase/runtime';
import { collections, fields, items, sites, type Database } from '@lumibase/database';
import { and, eq, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { withAuth } from '../../middleware/auth';
import { grantPublicRead } from '../../services/auth/public-access';
import { writeOpenApiConfig } from '../../services/openapi/openapi-config';
import { handleGraphQL, invalidateSiteSchema } from '../yoga';

/**
 * Read-only GraphQL for the public realm (#356), through the real `withAuth`
 * anonymous branch, the real Yoga handler and Postgres. Abuse cases:
 *
 *  - writes (mutation, also over GET) and subscriptions never execute;
 *  - a collection the `public` role cannot read is not in the schema at all;
 *  - drafts, soft-deleted rows and another site's rows never come back;
 *  - introspection is off unless the site opened its API description to the
 *    public realm, and field suggestions do not name schema members;
 *  - depth and cost limits are tighter than for signed-in callers;
 *  - a site without public access stays at 401.
 */

const SITE_A = 'site_gql_public_a_it';
const SITE_B = 'site_gql_public_b_it';
const SITE_OFF = 'site_gql_public_off_it';

describe.skipIf(!hasDbIntegrationUrl)('GraphQL public realm (#356, DB integration)', () => {
  let db: Database;
  let cache: MemoryCacheProvider;

  function app(siteId: string, env: Record<string, unknown> = {}) {
    const a = new Hono<AppEnv>();
    a.use('*', async (c, next) => {
      (c as unknown as { env: Record<string, unknown> }).env = { LUMIBASE_ENV: 'production', ...env };
      c.set('db', db);
      c.set('siteId', siteId);
      c.set('requestId', 'req_gql_public');
      c.set('runtime', { cache } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    a.use('*', withAuth());
    a.all('/api/v1/graphql', (c) => handleGraphQL(c));
    return a;
  }

  async function gql(siteId: string, query: string, opts: { env?: Record<string, unknown> } = {}) {
    const res = await app(siteId, opts.env).request('/api/v1/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ query }),
    });
    const body = res.status === 401 ? null : ((await res.json()) as {
      data?: Record<string, unknown> | null;
      errors?: Array<{ message: string; extensions?: { code?: string } }>;
    });
    return { status: res.status, body };
  }

  async function articleCount(siteId: string): Promise<number> {
    const [row] = await db
      .select({ n: sql<number>`count(*)::int` })
      .from(items)
      .innerJoin(collections, eq(collections.id, items.collectionId))
      .where(and(eq(items.siteId, siteId), eq(collections.name, 'articles')));
    return row?.n ?? 0;
  }

  beforeAll(async () => {
    db = await connectDbIntegration('graphql-public-realm');
  });

  afterAll(async () => {
    if (!db) return;
    for (const s of [SITE_A, SITE_B, SITE_OFF]) await db.delete(sites).where(eq(sites.id, s)).catch(() => undefined);
  });

  beforeEach(async () => {
    cache = new MemoryCacheProvider();
    for (const s of [SITE_A, SITE_B, SITE_OFF]) {
      invalidateSiteSchema(s);
      await db.delete(sites).where(eq(sites.id, s));
      await db
        .insert(sites)
        .values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: s, name: s });
      for (const name of ['articles', 'secrets']) {
        const [coll] = await db.insert(collections).values({ siteId: s, name }).returning({ id: collections.id });
        await db.insert(fields).values({ siteId: s, collectionId: coll!.id, name: 'title', type: 'string', interface: 'input' });
        await db.insert(items).values([
          { id: `${s}_${name}_pub`, siteId: s, collectionId: coll!.id, status: 'published', data: { title: `${s} ${name} live` } },
          { id: `${s}_${name}_draft`, siteId: s, collectionId: coll!.id, status: 'draft', data: { title: `${s} ${name} draft` } },
          {
            id: `${s}_${name}_gone`,
            siteId: s,
            collectionId: coll!.id,
            status: 'published',
            data: { title: `${s} ${name} deleted` },
            deletedAt: new Date(),
          },
        ]);
      }
    }
    // Sites A and B let anonymous visitors read published articles; secrets stay private.
    // SITE_OFF never enables public access.
    for (const s of [SITE_A, SITE_B]) await grantPublicRead(db, s, { collection: 'articles' });
  });

  it('serves published, live articles of the request site only', async () => {
    const { status, body } = await gql(SITE_A, '{ articles { id title } }');
    expect(status).toBe(200);
    expect(body!.errors).toBeUndefined();
    expect(body!.data!.articles).toEqual([{ id: `${SITE_A}_articles_pub`, title: `${SITE_A} articles live` }]);
  });

  it('does not reach another site by id', async () => {
    const { body } = await gql(SITE_A, `{ articles_by_id(id: "${SITE_B}_articles_pub") { id } }`);
    expect(body!.data?.articles_by_id ?? null).toBeNull();
  });

  it.each([
    ['a draft', `${SITE_A}_articles_draft`],
    ['a soft-deleted row', `${SITE_A}_articles_gone`],
  ])('does not return %s by id', async (_label, id) => {
    const { body } = await gql(SITE_A, `{ articles_by_id(id: "${id}") { id } }`);
    expect(body!.data?.articles_by_id ?? null).toBeNull();
  });

  it('does not let the caller ask for a draft cohort', async () => {
    const { body } = await gql(SITE_A, '{ articles(publicationState: draft) { id } }');
    const ids = ((body!.data?.articles as Array<{ id: string }> | undefined) ?? []).map((r) => r.id);
    expect(ids).not.toContain(`${SITE_A}_articles_draft`);
  });

  it('leaves an unreadable collection out of the schema', async () => {
    const listed = await gql(SITE_A, '{ _collections }');
    expect(listed.body!.data!._collections).toEqual(['articles']);
    const probe = await gql(SITE_A, '{ secrets { id title } }');
    expect(probe.body!.data ?? null).toBeNull();
    expect(probe.body!.errors![0]!.message).toBe('Cannot query field "secrets" on type "Query".');
  });

  it.each([
    ['create', 'mutation { create_articles(data: { title: "spam" }) { id } }'],
    ['update', `mutation { update_articles(id: "${SITE_A}_articles_pub", data: { title: "x" }) { id } }`],
    ['delete', `mutation { delete_articles(id: "${SITE_A}_articles_pub") }`],
    ['subscribe', 'subscription { articles_events { itemId } }'],
  ])('refuses %s and writes nothing', async (_label, query) => {
    const before = await articleCount(SITE_A);
    const { body } = await gql(SITE_A, query);
    expect(body!.data ?? null).toBeNull();
    expect(body!.errors!.some((e) => e.extensions?.code === 'PUBLIC_READ_ONLY')).toBe(true);
    expect(await articleCount(SITE_A)).toBe(before);
    const [row] = await db.select({ data: items.data, deletedAt: items.deletedAt }).from(items).where(eq(items.id, `${SITE_A}_articles_pub`));
    expect(row).toMatchObject({ data: { title: `${SITE_A} articles live` }, deletedAt: null });
  });

  it('refuses a mutation sent over GET', async () => {
    const before = await articleCount(SITE_A);
    const query = encodeURIComponent('mutation { create_articles(data: { title: "spam" }) { id } }');
    const res = await app(SITE_A).request(`/api/v1/graphql?query=${query}`);
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(await articleCount(SITE_A)).toBe(before);
  });

  it('blocks introspection, even outside production, until the site opens it', async () => {
    const intro = '{ __schema { queryType { name } } }';
    for (const env of [{}, { LUMIBASE_ENV: 'development' }]) {
      const { body } = await gql(SITE_A, intro, { env });
      expect(body!.data ?? null).toBeNull();
      expect(body!.errors![0]!.message).toMatch(/introspection/i);
    }
    await writeOpenApiConfig(db, SITE_A, { enabled: true, realms: ['public'] });
    const open = await gql(SITE_A, intro);
    expect(open.body!.errors).toBeUndefined();
    expect(open.body!.data).toEqual({ __schema: { queryType: { name: 'Query' } } });
    // Opening it on one site does not open another.
    const other = await gql(SITE_B, intro);
    expect(other.body!.errors![0]!.message).toMatch(/introspection/i);
  });

  it('refuses a field the public role cannot read exactly like a field that does not exist (AZ-09)', async () => {
    const [coll] = await db.select({ id: collections.id }).from(collections).where(and(eq(collections.siteId, SITE_A), eq(collections.name, 'articles')));
    await db.insert(fields).values({ siteId: SITE_A, collectionId: coll!.id, name: 'internal_score', type: 'integer', interface: 'input' });
    await grantPublicRead(db, SITE_A, { collection: 'articles', fields: ['title'] });
    invalidateSiteSchema(SITE_A);
    cache = new MemoryCacheProvider();
    const hidden = await gql(SITE_A, '{ articles { id internal_score } }');
    const missing = await gql(SITE_A, '{ articles { id no_such_field } }');
    expect(hidden.body!.data ?? null).toBeNull();
    expect(hidden.body!.errors![0]!.message).toBe('Cannot query field "internal_score" on type "Articles".');
    expect(missing.body!.errors![0]!.message).toBe('Cannot query field "no_such_field" on type "Articles".');
    // The readable field is still served.
    const ok = await gql(SITE_A, '{ articles { id title } }');
    expect(ok.body!.errors).toBeUndefined();
    expect(ok.body!.data!.articles).toEqual([{ id: `${SITE_A}_articles_pub`, title: `${SITE_A} articles live` }]);
  });

  it('does not suggest field names', async () => {
    const { body } = await gql(SITE_A, '{ article { id } }');
    expect(body!.errors![0]!.message).toBe('Cannot query field "article" on type "Query".');
  });

  it('applies the tighter public depth and cost limits', async () => {
    const deep = await gql(SITE_A, '{ articles { id } }', { env: { LUMIBASE_GQL_PUBLIC_MAX_DEPTH: '1' } });
    expect(deep.body!.errors![0]!.message).toMatch(/maximum depth/);
    const costly = await gql(SITE_A, '{ articles(limit: 100) { id title } }', { env: { LUMIBASE_GQL_PUBLIC_MAX_COST: '10' } });
    expect(costly.body!.data ?? null).toBeNull();
    expect(costly.body!.errors!.length).toBeGreaterThan(0);
  });

  it('picks up a newly granted collection without waiting for the schema TTL', async () => {
    await grantPublicRead(db, SITE_A, { collection: 'secrets' });
    cache = new MemoryCacheProvider();
    const { body } = await gql(SITE_A, '{ secrets { id } }');
    expect(body!.errors).toBeUndefined();
    expect(body!.data!.secrets).toEqual([{ id: `${SITE_A}_secrets_pub` }]);
  });

  it('stays 401 on a site without public access', async () => {
    const { status } = await gql(SITE_OFF, '{ _collections }');
    expect(status).toBe(401);
  });
});
