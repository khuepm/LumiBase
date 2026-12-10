import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sql } from 'drizzle-orm';
import { collections, fields, permissions, policies, rolePolicies, roles, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { ContentVersionService } from '../content-version-service';
import { ItemService } from '../item-service';

/**
 * Content versions and revision history are side stores keyed by item: they
 * must be authorised against that item exactly like the CRUD path — row rule
 * and field mask for reads, `update` for writes. A role that can only read
 * its own posts (and never `price`) must not read, edit or delete another
 * post's drafts, nor see `price` in any snapshot.
 */

const SITE = 'site_cv_acl';

describe.skipIf(!hasDbIntegrationUrl)('content versions + revisions — item ACL (DB integration)', () => {
  let db: Database;
  let admin: ItemService;
  let editor: ItemService;
  let mine: string;
  let theirs: string;

  beforeAll(async () => {
    db = await connectDbIntegration('content-version-acl');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(sql`${sites.id} = ${SITE}`).catch(() => undefined);
  });

  beforeEach(async () => {
    await db.delete(sites).where(sql`${sites.id} = ${SITE}`);
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE });
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: 'posts', label: 'Posts' }).returning({ id: collections.id });
    await db.insert(fields).values(['title', 'owner', 'price'].map((name) => ({ siteId: SITE, collectionId: coll!.id, name, type: 'string', interface: 'input' })));
    const [role] = await db.insert(roles).values({ siteId: SITE, key: 'editor', name: 'Editor', adminAccess: false, appAccess: true }).returning({ id: roles.id });
    const [policy] = await db.insert(policies).values({ siteId: SITE, key: 'editor', name: 'Editor', adminAccess: false, appAccess: true, enforceTfa: false }).returning({ id: policies.id });
    await db.insert(rolePolicies).values({ roleId: role!.id, policyId: policy!.id, priority: 0 });
    const own = { owner: { _eq: 'ed' } };
    await db.insert(permissions).values([
      { siteId: SITE, policyId: policy!.id, collection: 'posts', action: 'read', fields: ['title', 'owner'], permissions: own },
      { siteId: SITE, policyId: policy!.id, collection: 'posts', action: 'update', fields: ['title'], permissions: own },
    ]);

    admin = new ItemService({ db, siteId: SITE, userId: null });
    editor = new ItemService({
      db, siteId: SITE, userId: null,
      permissionCtx: { userId: null, siteId: SITE, roleId: role!.id, ip: null, headers: {} },
    });
    mine = ((await admin.create('posts', { data: { title: 'Mine', owner: 'ed', price: '10' } })) as { id: string }).id;
    theirs = ((await admin.create('posts', { data: { title: 'Theirs', owner: 'bo', price: '99' } })) as { id: string }).id;
    const adminVersions = new ContentVersionService({ db, siteId: SITE, userId: null, items: admin });
    await adminVersions.create('posts', mine, 'draft', 'Draft');
    await adminVersions.create('posts', theirs, 'draft', 'Draft');
    await admin.patch('posts', theirs, { data: { title: 'Theirs v2' } });
  });

  const versions = () => new ContentVersionService({ db, siteId: SITE, userId: null, items: editor });

  it("cannot read, edit or delete another item's version", async () => {
    await expect(versions().get('posts', theirs, 'draft')).rejects.toMatchObject({ status: 404 });
    await expect(versions().list('posts', theirs)).rejects.toMatchObject({ status: 404 });
    await expect(versions().update('posts', theirs, 'draft', { name: 'pwned' })).rejects.toMatchObject({ status: 404 });
    await expect(versions().remove('posts', theirs, 'draft')).rejects.toMatchObject({ status: 404 });
    const still = await new ContentVersionService({ db, siteId: SITE, userId: null, items: admin }).get('posts', theirs, 'draft');
    expect(still?.name).toBe('Draft');
  });

  it('reads its own version field-masked and may only write writable fields', async () => {
    const v = await versions().get('posts', mine, 'draft');
    expect(v?.data).toEqual({ title: 'Mine', owner: 'ed' });
    expect((await versions().compare('posts', mine, 'draft')).version).not.toHaveProperty('price');
    await expect(versions().update('posts', mine, 'draft', { data: { price: '0' } })).rejects.toMatchObject({ status: 403 });
    expect((await versions().update('posts', mine, 'draft', { data: { title: 'Edited' } })).data).toEqual({ title: 'Edited' });
  });

  it("revision history: another item's is refused, its own is field-masked", async () => {
    await expect(editor.listRevisions('posts', theirs)).rejects.toMatchObject({ status: 404 });
    expect(JSON.stringify(await editor.listRevisions('posts', mine))).not.toContain('"price"');
    // System callers (no principal) are unchanged.
    expect((await admin.listRevisions('posts', theirs)).length).toBeGreaterThan(0);
  });
});
