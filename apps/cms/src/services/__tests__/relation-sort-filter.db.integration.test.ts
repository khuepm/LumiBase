import { eq, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { collections, fields, items, relations, sites, type Database } from '@lumibase/database';
import { ItemService, type ItemRow } from '../item-service';
import { PermissionService, type CompiledPermission } from '../permission-service';
import { FIELD_FORBIDDEN_CODE } from '../filter-guard';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';

/**
 * Sort and filter through one many-to-one relation (#1256 TB07) against REAL
 * PostgreSQL: `posts.author` → `people`. The related collection's row rule
 * and field mask decide what a sort or filter can see, so a hidden person's
 * values cannot be inferred from the posts list (AC09).
 *
 * Skips without DATABASE_URL (runs in the CI `db-integration` job).
 */

const SITE = 'site_1256_relation_query';
const CTX = { userId: 'u1', siteId: SITE, roleId: 'r1', ip: null, headers: {} };

function perm(collection: string, fields: string[], rule: CompiledPermission['rule'] = null): CompiledPermission {
  return { collection, action: 'read', rule, fields, presets: {}, validation: {}, sources: [{ policyId: 'p', policyName: 'P' }] };
}

async function seed(db: Database): Promise<Record<string, string>> {
  await db.delete(sites).where(eq(sites.id, SITE));
  await db.insert(sites).values({
    organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
    id: SITE,
    name: '1256 relation query',
  });
  const [posts] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning({ id: collections.id });
  const [people] = await db.insert(collections).values({ siteId: SITE, name: 'people', label: 'People' }).returning({ id: collections.id });
  await db.insert(fields).values([
    { siteId: SITE, collectionId: posts!.id, name: 'title', type: 'string', interface: 'input' },
    { siteId: SITE, collectionId: posts!.id, name: 'author', type: 'string', interface: 'relation-m2o' },
    { siteId: SITE, collectionId: posts!.id, name: 'meta', type: 'json', interface: 'input' },
    { siteId: SITE, collectionId: people!.id, name: 'name', type: 'string', interface: 'input' },
    { siteId: SITE, collectionId: people!.id, name: 'age', type: 'integer', interface: 'input' },
    { siteId: SITE, collectionId: people!.id, name: 'salary', type: 'integer', interface: 'input' },
    { siteId: SITE, collectionId: people!.id, name: 'team', type: 'string', interface: 'input' },
  ]);
  await db.insert(relations).values({ siteId: SITE, type: 'm2o', manyCollection: 'posts', manyField: 'author', oneCollection: 'people' });

  const open = new ItemService({ db, siteId: SITE });
  const ids: Record<string, string> = {};
  for (const [key, data] of [
    ['ada', { name: 'Ada', age: 36, salary: 900, team: 'core' }],
    ['bob', { name: 'Bob', age: 9, salary: 100, team: 'core' }],
    ['cy', { name: 'Cy', age: 100, salary: 500, team: 'secret' }],
  ] as const) {
    ids[key] = ((await open.create('people', { data })) as { id: string }).id;
  }
  for (const [title, author] of [
    ['p-ada', ids.ada],
    ['p-bob', ids.bob],
    ['p-cy', ids.cy],
    ['p-none', null],
  ] as const) {
    await open.create('posts', { data: { title, author, meta: { tag: title } } });
  }
  return ids;
}

const titles = (res: { data: unknown[] }) => res.data.map((r) => ((r as ItemRow).data as { title: string }).title);

describe.skipIf(!hasDbIntegrationUrl)('#1256 TB07 relation sort / filter — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('relation-sort-filter');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });

  beforeEach(async () => {
    await seed(db);
  });

  afterEach(() => vi.restoreAllMocks());

  it('filters and sorts by a related field, typed by the related schema', async () => {
    const svc = new ItemService({ db, siteId: SITE });
    expect(titles(await svc.list('posts', { filter: { 'author.name': { _contains: 'a' } } }))).toEqual(['p-ada']);
    // `age` is an integer on people: 9 < 36 < 100 numerically, not as text.
    expect(titles(await svc.list('posts', { sort: ['author.age'], filter: { author: { _nnull: true } } }))).toEqual(['p-bob', 'p-ada', 'p-cy']);
    expect(titles(await svc.list('posts', { filter: { 'author.age': { _gt: 10 } }, sort: ['-author.age'] }))).toEqual(['p-cy', 'p-ada']);
    // Exact totals follow the relation filter.
    expect((await svc.list('posts', { filter: { 'author.team': { _eq: 'core' } } })).meta).toMatchObject({ total: 2 });
  });

  it('keeps a dotted key on a non-relation field a JSON path', async () => {
    const svc = new ItemService({ db, siteId: SITE });
    expect(titles(await svc.list('posts', { filter: { 'meta.tag': { _eq: 'p-bob' } } }))).toEqual(['p-bob']);
  });

  it('applies the related row rule: a hidden person can neither be matched nor ordered by', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(async (collection) =>
      collection === 'posts' ? perm('posts', ['*']) : perm('people', ['*'], { team: { _neq: 'secret' } } as never),
    );
    const svc = new ItemService({ db, siteId: SITE, permissionCtx: CTX });
    expect(titles(await svc.list('posts', { filter: { 'author.name': { _eq: 'Cy' } } }))).toEqual([]);
    expect(titles(await svc.list('posts', { filter: { 'author.age': { _gte: 50 } } }))).toEqual([]);
    // Ordered like a post without an author (NULL last ascending, then by id).
    const sorted = titles(await svc.list('posts', { sort: ['author.age'] }));
    expect(sorted.slice(0, 2)).toEqual(['p-bob', 'p-ada']);
    expect(new Set(sorted.slice(2))).toEqual(new Set(['p-cy', 'p-none']));
  });

  it('refuses a hidden related field, and a related collection without read, before reading items', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(async (collection) =>
      collection === 'posts' ? perm('posts', ['*']) : perm('people', ['*', '-salary']),
    );
    const svc = new ItemService({ db, siteId: SITE, permissionCtx: CTX });
    for (const params of [
      { filter: { 'author.salary': { _gt: 500 } } },
      { filter: { _or: [{ title: { _eq: 'x' } }, { 'author.salary': { _null: true } }] } },
      { sort: ['-author.salary'] },
    ]) {
      await expect(svc.list('posts', params as never)).rejects.toMatchObject({ code: FIELD_FORBIDDEN_CODE, status: 403 });
    }

    vi.restoreAllMocks();
    vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(async (collection) =>
      collection === 'posts' ? perm('posts', ['*']) : null,
    );
    const noPeople = new ItemService({ db, siteId: SITE, permissionCtx: CTX });
    await expect(noPeople.list('posts', { sort: ['author.name'] })).rejects.toMatchObject({ code: FIELD_FORBIDDEN_CODE, status: 403 });
  });

  it('refuses a relation key whose foreign key is hidden on the listed collection, like any hidden field', async () => {
    vi.spyOn(PermissionService.prototype, 'canAccess').mockImplementation(async (collection) =>
      collection === 'posts' ? perm('posts', ['title']) : perm('people', ['*']),
    );
    const svc = new ItemService({ db, siteId: SITE, permissionCtx: CTX });
    await expect(svc.list('posts', { filter: { 'author.name': { _eq: 'Ada' } } })).rejects.toMatchObject({
      code: FIELD_FORBIDDEN_CODE,
      message: 'Field "author.name" cannot be used in a filter or sort.',
    });
  });

  it('applies the requested publication cohort to the related rows', async () => {
    const ids = await seed(db);
    await db.update(items).set({ status: 'published' }).where(eq(items.siteId, SITE));
    await db.update(items).set({ status: 'draft' }).where(eq(items.id, ids.bob!));
    const live = new ItemService({ db, siteId: SITE, publicationState: 'live' });
    // A draft author is outside the live cohort: it neither matches nor orders.
    expect(titles(await live.list('posts', { filter: { 'author.name': { _eq: 'Bob' } } }))).toEqual([]);
    expect(titles(await live.list('posts', { filter: { 'author.name': { _eq: 'Ada' } } }))).toEqual(['p-ada']);
    const pair = { title: { _in: ['p-ada', 'p-bob'] } };
    expect(titles(await live.list('posts', { filter: pair, sort: ['author.age'] }))).toEqual(['p-ada', 'p-bob']);
    // Without a cohort Bob (9) sorts before Ada (36).
    const all = new ItemService({ db, siteId: SITE });
    expect(titles(await all.list('posts', { filter: pair, sort: ['author.age'] }))).toEqual(['p-bob', 'p-ada']);
  });

  it('pages through tied related values exactly once', async () => {
    const svc = new ItemService({ db, siteId: SITE });
    const seen: string[] = [];
    for (let offset = 0; offset < 4; offset += 1) {
      const page = await svc.list('posts', { sort: ['author.team'], limit: 1, offset });
      seen.push(...titles(page));
    }
    expect(seen.sort()).toEqual(['p-ada', 'p-bob', 'p-cy', 'p-none']);
    const rows = await db.select({ id: items.id }).from(items).where(eq(items.siteId, SITE));
    expect(rows.length).toBe(7);
  });
});
