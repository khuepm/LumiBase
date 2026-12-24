import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, sql } from 'drizzle-orm';
import {
  collections, fields, permissions, policies, revisions, sites, userPolicies, userSites, users, type Database,
} from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { ItemService } from '../item-service';

/**
 * A write answers with no more than the caller could read back: the field mask
 * and the row rule of `read` apply to the row every write method returns.
 */

const SITE = 'site_write_mask_it';
const USER = 'usr_write_mask_it';
const POLICY = 'pol_write_mask_it';

type Row = { id: string; version: number; status: string; data: Record<string, unknown> };

describe.skipIf(!hasDbIntegrationUrl)('ItemService write results follow the read permission', () => {
  let db: Database;
  let system: ItemService;

  const cleanup = async () => {
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(users).where(eq(users.id, USER));
  };
  beforeAll(async () => {
    db = await connectDbIntegration('item-write-result-mask');
  });
  afterAll(async () => {
    if (db) await cleanup().catch(() => undefined);
  });
  beforeEach(async () => {
    await cleanup();
    await db.insert(sites).values({
      organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: 'Write mask',
    });
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning();
    await db.insert(fields).values(
      ['title', 'secret', 'team'].map((name) => ({
        siteId: SITE, collectionId: coll!.id, name, type: 'string', interface: 'input',
      })),
    );
    await db.insert(users).values({ id: USER, email: 'write-mask@example.dev' });
    await db.insert(userSites).values({ userId: USER, siteId: SITE });
    await db.insert(policies).values({ id: POLICY, siteId: SITE, name: 'Writer' });
    await db.insert(userPolicies).values({ userId: USER, siteId: SITE, policyId: POLICY });
    system = new ItemService({ db, siteId: SITE });
  });

  async function caller(read: { fields?: string[]; rule?: Record<string, unknown> } | null): Promise<ItemService> {
    await db.insert(permissions).values([
      { siteId: SITE, policyId: POLICY, collection: 'posts', action: 'create' },
      { siteId: SITE, policyId: POLICY, collection: 'posts', action: 'update' },
      ...(read
        ? [{ siteId: SITE, policyId: POLICY, collection: 'posts', action: 'read', fields: read.fields ?? ['*'], permissions: read.rule ?? {} }]
        : []),
    ]);
    return new ItemService({
      db, siteId: SITE, userId: USER, permissionCtx: { userId: USER, siteId: SITE, roles: [], headers: {} } as never,
    });
  }
  const seed = async (data: Record<string, unknown> = { title: 'a', secret: 's3', team: 'red' }) =>
    (await system.create('posts', { data })) as Row;
  const stored = async (id: string) => ((await system.detail('posts', id)) as Row).data;

  it('patch and replace leave out masked fields, also for an empty patch', async () => {
    const { id } = await seed();
    const svc = await caller({ fields: ['title', 'team'] });
    const read = ((await svc.detail('posts', id)) as Row).data;
    expect(read).toEqual({ title: 'a', team: 'red' });
    const empty = (await svc.patch('posts', id, { data: {} })) as Row;
    expect(empty.data).toEqual(read);
    expect(((await svc.patch('posts', id, { data: { title: 'b' } })) as Row).data).toEqual({ title: 'b', team: 'red' });
    const replaced = (await svc.replace('posts', id, { data: { title: 'c' } })) as Row;
    expect(replaced.data).toEqual(((await svc.detail('posts', id)) as Row).data);
    expect(replaced.data).not.toHaveProperty('secret');
    expect(replaced.version).toBeGreaterThan(empty.version);
  });

  it('a masked answer does not change what is stored', async () => {
    const { id } = await seed();
    const svc = await caller({ fields: ['title'] });
    await svc.patch('posts', id, { data: { title: 'b' } });
    expect(await stored(id)).toEqual({ title: 'b', secret: 's3', team: 'red' });
  });

  it('create, bulk create and bulk update leave out masked fields', async () => {
    const { id } = await seed();
    const svc = await caller({ fields: ['title'] });
    const created = (await svc.create('posts', { data: { title: 'n', secret: 'x' } })) as Row;
    expect(created.data).toEqual({ title: 'n' });
    expect(await stored(created.id)).toMatchObject({ title: 'n', secret: 'x' });
    const bulk = (await svc.bulk('posts', 'create', [{ title: '1', secret: 'x' }, { title: '2', secret: 'y' }])) as Row[];
    expect(bulk.map((r) => r.data)).toEqual([{ title: '1' }, { title: '2' }]);
    const updated = (await svc.bulk('posts', 'update', [{ id, title: 'z' }])) as Row[];
    expect(updated[0]!.data).not.toHaveProperty('secret');
    expect(updated[0]!.data).toMatchObject({ title: 'z' });
  });

  it('reverting to a revision leaves out masked fields', async () => {
    const { id } = await seed();
    await system.patch('posts', id, { data: { title: 'b' } });
    const history = await db.select().from(revisions).where(eq(revisions.itemId, id));
    const first = history.find((r) => (r.delta as { before: unknown }).before === null)!;
    const svc = await caller({ fields: ['title'] });
    expect(((await svc.revertRevision('posts', id, first.id)) as Row).data).toEqual({ title: 'a' });
    expect(((await svc.restoreRevisionFields('posts', id, first.id, ['title'])) as Row).data).toEqual({ title: 'a' });
  });

  it('answers with no values when the caller has no read grant', async () => {
    const { id } = await seed();
    const svc = await caller(null);
    const row = (await svc.patch('posts', id, { data: { title: 'b' } })) as Row;
    expect(row).toMatchObject({ id, status: 'draft', data: {} });
    expect(((await svc.create('posts', { data: { title: 'n' } })) as Row).data).toEqual({});
    expect(await stored(id)).toMatchObject({ title: 'b' });
  });

  it('answers with values only for rows the read rule matches', async () => {
    const red = await seed();
    const blue = await seed({ title: 'a', secret: 's', team: 'blue' });
    const svc = await caller({ rule: { team: { _eq: 'red' } } });
    const rows = (await svc.bulk('posts', 'update', [{ id: red.id, title: 'b' }, { id: blue.id, title: 'b' }])) as Row[];
    expect(rows.map((r) => r.data['team'])).toEqual(['red', undefined]);
    expect(rows[1]!.data).toEqual({});
  });

  it('a system caller and a caller who reads everything get the full row', async () => {
    const { id } = await seed();
    expect(((await system.patch('posts', id, { data: { title: 'b' } })) as Row).data).toEqual({ title: 'b', secret: 's3', team: 'red' });
    const svc = await caller({});
    expect(((await svc.patch('posts', id, { data: { title: 'c' } })) as Row).data).toEqual({ title: 'c', secret: 's3', team: 'red' });
  });
});
