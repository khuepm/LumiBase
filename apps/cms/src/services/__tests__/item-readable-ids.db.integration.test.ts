import { inArray, sql } from 'drizzle-orm';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { collections, fields, items, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { itemServiceForPrincipal } from '../item-service-factory';
import type { ItemServiceDeps } from '../item-service';
import type { MagicContext } from '../permission-dsl';
import { PermissionService, type CompiledPermission } from '../permission-service';

/** `readableIds` answers with the ids `list` returns to the same principal (E16 G1-T1). */

const A = 'site_e16_ids_a';
const B = 'site_e16_ids_b';
const USER = 'usr_e16_ids';

const grant = (over: Partial<CompiledPermission> = {}) =>
  ({
    collection: 'posts',
    action: 'read',
    rule: null,
    fields: ['*'],
    presets: {},
    validation: {},
    sources: [{ policyId: 'p', policyName: 'P' }],
    ...over,
  }) as CompiledPermission;

describe.skipIf(!hasDbIntegrationUrl)('ItemService.readableIds (real PostgreSQL)', () => {
  let db: Database;
  const ALL = ['pub', 'draft', 'mine', 'shadow', 'gone', 'missing', 'elsewhere', 'stray', 'page'];

  const service = (over: Partial<ItemServiceDeps> = {}) =>
    itemServiceForPrincipal({ db, siteId: A, ...over }, {
      userId: USER, siteId: A, roleId: null, user: { id: USER }, ip: null, headers: {}, apiKey: null,
    } as unknown as MagicContext);
  const allow = (over: Partial<CompiledPermission> = {}) =>
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(grant(over));
  const readable = async (svc = service()) => [...(await svc.readableIds('posts', ALL))].sort();
  const listed = async (svc = service()) =>
    (await svc.list('posts', { limit: 200 })).data.map((row) => (row as { id: string }).id).sort();

  beforeAll(async () => {
    db = await connectDbIntegration('item-readable-ids');
    await db.delete(sites).where(inArray(sites.id, [A, B]));
    for (const id of [A, B]) {
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id, name: id,
      });
    }
    await db.execute(sql`INSERT INTO lumibase_users (id, email) VALUES (${USER}, ${`${USER}@test.local`}) ON CONFLICT DO NOTHING`);
    const collection = async (siteId: string, name: string) => {
      const [row] = await db.insert(collections).values({ siteId, name }).returning();
      await db.insert(fields).values([
        { siteId, collectionId: row!.id, name: 'title', type: 'string', interface: 'input' },
        { siteId, collectionId: row!.id, name: 'team', type: 'string', interface: 'input' },
      ]);
      return row!.id;
    };
    const posts = await collection(A, 'posts');
    const pages = await collection(A, 'pages');
    const other = await collection(B, 'posts');
    const row = (id: string, over: Partial<typeof items.$inferInsert> = {}) => ({
      id, siteId: A, collectionId: posts, status: 'published', data: { title: id, team: 'red' }, ...over,
    });
    await db.insert(items).values([
      row('pub'),
      row('draft', { status: 'draft', data: { title: 'draft', team: 'blue' } }),
      row('mine', { userCreated: USER }),
      // A `status` key inside the data is not the status of the item.
      row('shadow', { status: 'draft', data: { title: 'shadow', team: 'red', status: 'published' } }),
      row('gone', { deletedAt: new Date() }),
      row('page', { collectionId: pages }),
      row('elsewhere', { siteId: B, collectionId: other }),
      // Another site's row under this collection id: the site condition alone keeps it out.
      row('stray', { siteId: B }),
    ]);
  });
  afterEach(() => vi.restoreAllMocks());
  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(inArray(sites.id, [A, B])).catch(() => undefined);
    await db.execute(sql`DELETE FROM lumibase_users WHERE id = ${USER}`).catch(() => undefined);
  });

  it('without a rule, keeps the live items of the collection and nothing else', async () => {
    allow();
    expect(await readable()).toEqual(['draft', 'mine', 'pub', 'shadow']);
  });

  it('applies a rule on a data field', async () => {
    allow({ rule: { team: { _eq: 'blue' } } as never });
    expect(await readable()).toEqual(['draft']);
    expect(await readable()).toEqual(await listed());
  });

  it.each([
    [{ status: { _eq: 'published' } }, ['mine', 'pub']],
    [{ status: { _neq: 'draft' } }, ['mine', 'pub']],
    [{ status: { _in: ['published'] } }, ['mine', 'pub']],
    [{ status: { _nin: ['published'] } }, ['draft', 'shadow']],
    [{ user_created: { _eq: '$CURRENT_USER' } }, ['mine']],
  ])('agrees with list() for the rule %j', async (rule, expected) => {
    allow({ rule: rule as never });
    expect(await readable()).toEqual(expected);
    expect(await readable()).toEqual(await listed());
  });

  it('keeps ids of this site and this collection only', async () => {
    allow();
    expect([...(await service().readableIds('posts', ['elsewhere', 'stray', 'page']))]).toEqual([]);
    expect([...(await service().readableIds('pages', ['pub', 'page']))]).toEqual(['page']);
  });

  it('applies the publication cohort of the service', async () => {
    allow();
    const live = service({ publicationState: 'live' });
    expect(await readable(live)).toEqual(['mine', 'pub']);
    expect(await readable(live)).toEqual(await listed(live));
  });

  it('asks nothing for no ids, and counts a repeated id once', async () => {
    allow();
    const select = vi.spyOn(db, 'select');
    expect((await service().readableIds('posts', [])).size).toBe(0);
    expect(select).not.toHaveBeenCalled();
    select.mockRestore();
    expect([...(await service().readableIds('posts', Array.from({ length: 501 }, () => 'pub')))]).toEqual(['pub']);
  });

  it('refuses more than 500 ids, an unknown collection and a caller without read', async () => {
    allow();
    await expect(service().readableIds('posts', Array.from({ length: 501 }, (_, i) => `i${i}`)))
      .rejects.toMatchObject({ code: 'VALIDATION' });
    await expect(service().readableIds('nope', ['pub'])).rejects.toMatchObject({ code: 'NOT_FOUND' });
    vi.restoreAllMocks();
    vi.spyOn(PermissionService.prototype, 'canAccess').mockResolvedValue(null);
    await expect(service().readableIds('posts', ['pub'])).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
});
