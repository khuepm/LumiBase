import { eq, sql } from 'drizzle-orm';
import type { PolicyRule, RealtimeEvent } from '@lumibase/contracts';
import { collections, fields, realtimePermissionGroups, sites, users, type Database } from '@lumibase/database';
import type { RealtimeEventLike, RealtimeProvider } from '@lumibase/runtime';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { ItemService } from '../../services/item-service';
import type { MagicContext } from '../../services/permission-dsl';
import type { PermissionBundle } from '../../services/permission-service';
import { resolveDelivery, type FanoutSession } from '../fan-out';
import { ADMIN_GROUP, RealtimePermissionGroupStore } from '../permission-groups';
import { registerStudioGroup } from '../studio-grant';

/**
 * #353 on real PostgreSQL: item writes through `ItemService`, permission
 * groups stored by ticket issuance, and what each of several subscribers of
 * ONE collection would be sent.
 */

const SITE = 'site_353_fanout';
const OTHER_SITE = 'site_353_other';
const STAFF = 'staff';
const ACTOR = 'usr_353_actor';

const readBundle = (rule: unknown, fieldList: string[]): Pick<PermissionBundle, 'admin' | 'byKey'> => ({
  admin: false,
  byKey: {
    [`${STAFF}::read`]: {
      collection: STAFF,
      action: 'read',
      rule: rule as PolicyRule | null,
      fields: fieldList,
      presets: {},
      validation: {},
      sources: [],
    },
  },
});

const ctxFor = (userId: string, siteId = SITE): MagicContext => ({ userId, siteId, roleId: null, ip: null, headers: {} });

describe.skipIf(!hasDbIntegrationUrl)('#353 masked realtime fan-out — DB integration', () => {
  let db: Database;
  let published: RealtimeEventLike[] = [];
  const realtime: RealtimeProvider = {
    isAvailable: () => true,
    publish: async (_siteId, event) => {
      published.push(event);
    },
  };
  const service = () => new ItemService({ db, siteId: SITE, userId: ACTOR, realtime });

  /** A subscriber of `staff`, as the hub would hold it after a ticket. */
  const subscriber = (grant: { group: string; permVersion: number }, userId: string): FanoutSession => ({
    plane: 'studio',
    userId,
    subscriptions: new Set([STAFF]),
    channels: new Set(),
    group: grant.group,
    permVersion: grant.permVersion,
  });
  const received = (session: FanoutSession) =>
    published
      .map((e) => resolveDelivery(e as RealtimeEvent, session))
      .flatMap((d) => (d.kind === 'send' ? [d.message] : []));

  beforeAll(async () => {
    db = await connectDbIntegration('realtime-masked-fanout');
  });

  afterAll(async () => {
    if (!db) return;
    await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
    await db.delete(sites).where(eq(sites.id, OTHER_SITE)).catch(() => undefined);
    await db.delete(users).where(eq(users.id, ACTOR)).catch(() => undefined);
  });

  beforeEach(async () => {
    published = [];
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.delete(sites).where(eq(sites.id, OTHER_SITE));
    await db.insert(users).values({ id: ACTOR, email: 'actor@353.test', status: 'active' }).onConflictDoNothing();
    for (const id of [SITE, OTHER_SITE]) {
      await db.insert(sites).values({
        organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`,
        id,
        name: id,
      });
    }
    const [coll] = await db.insert(collections).values({ siteId: SITE, name: STAFF, label: 'Staff' }).returning({ id: collections.id });
    for (const name of ['name', 'salary', 'owner']) {
      await db.insert(fields).values({ siteId: SITE, collectionId: coll!.id, name, type: 'string', interface: 'input' });
    }
  });

  it('two subscribers of one collection: a masked field and a hidden row never reach the wrong one', async () => {
    // HR reads every row and field; a colleague reads only name+owner; an
    // employee reads only their own rows.
    const hr = await registerStudioGroup({ db, siteId: SITE, bundle: readBundle(null, ['*']), ctx: ctxFor('hr') });
    const colleague = await registerStudioGroup({ db, siteId: SITE, bundle: readBundle(null, ['name', 'owner']), ctx: ctxFor('col') });
    const alice = await registerStudioGroup({
      db,
      siteId: SITE,
      bundle: readBundle({ owner: { _eq: '$CURRENT_USER' } }, ['*', '-salary']),
      ctx: ctxFor('alice'),
    });
    const admin = await registerStudioGroup({ db, siteId: SITE, bundle: { admin: true, byKey: {} }, ctx: ctxFor('root') });
    expect(admin.group).toBe(ADMIN_GROUP);
    expect(new Set([hr.group, colleague.group, alice.group]).size).toBe(3);

    const svc = service();
    const bob = (await svc.create(STAFF, { data: { name: 'Bob', salary: '90000', owner: 'bob' } })) as { id: string };
    const ali = (await svc.create(STAFF, { data: { name: 'Alice', salary: '70000', owner: 'alice' } })) as { id: string };
    await svc.patch(STAFF, bob.id, { data: { salary: '95000' } });
    // Alice's row is handed to Bob: it leaves Alice's view.
    await svc.patch(STAFF, ali.id, { data: { owner: 'bob', salary: '71000' } });
    await svc.softDelete(STAFF, bob.id);

    // The envelope itself never carries row content.
    for (const e of published) expect(e.payload).toBeNull();

    const hrGot = received(subscriber(hr, 'hr'));
    expect(hrGot.map((m) => [m.action, m.itemId])).toEqual([
      ['create', bob.id],
      ['create', ali.id],
      ['update', bob.id],
      ['update', ali.id],
      ['delete', bob.id],
    ]);
    expect(hrGot[2]!.payload).toMatchObject({ id: bob.id, data: { name: 'Bob', salary: '95000', owner: 'bob' } });

    const colGot = received(subscriber(colleague, 'col'));
    expect(colGot).toHaveLength(5);
    expect(JSON.stringify(colGot)).not.toMatch(/salary|90000|95000|70000|71000/);
    expect(colGot[0]!.payload).toEqual({ id: bob.id, status: expect.any(String), data: { name: 'Bob', owner: 'bob' } });

    const aliceGot = received(subscriber(alice, 'alice'));
    // Bob's row never existed for Alice — not its create, update or delete.
    expect(aliceGot.map((m) => [m.action, m.itemId])).toEqual([
      ['create', ali.id],
      ['delete', ali.id], // virtual: the row left her view
    ]);
    expect(JSON.stringify(aliceGot)).not.toContain(bob.id);
    expect(JSON.stringify(aliceGot)).not.toMatch(/salary|Bob/);
    expect(aliceGot[1]!.payload).toBeNull();

    // Admin: everything, unmasked.
    expect(received(subscriber(admin, 'root'))).toHaveLength(5);
    // A session whose ticket carried no group gets nothing.
    expect(received({ ...subscriber(hr, 'x'), group: undefined })).toEqual([]);
    // The actor does not get its own writes back.
    expect(received(subscriber(admin, ACTOR))).toEqual([]);
  });

  it('a delete never carries the deleted row, and cascades are evaluated per row', async () => {
    const alice = await registerStudioGroup({
      db,
      siteId: SITE,
      bundle: readBundle({ owner: { _eq: '$CURRENT_USER' } }, ['*']),
      ctx: ctxFor('alice'),
    });
    const svc = service();
    const mine = (await svc.create(STAFF, { data: { name: 'Mine', owner: 'alice' } })) as { id: string };
    const theirs = (await svc.create(STAFF, { data: { name: 'Theirs', owner: 'bob' } })) as { id: string };
    published = [];
    await svc.softDelete(STAFF, mine.id);
    await svc.softDelete(STAFF, theirs.id);

    expect(JSON.stringify(published)).not.toMatch(/Mine|Theirs/);
    expect(received(subscriber(alice, 'alice'))).toEqual([
      { type: 'event', collection: STAFF, action: 'delete', itemId: mine.id, channel: undefined, payload: null },
    ]);
  });

  it('groups are site-scoped and versioned: another site and an older version are never served', async () => {
    const store = new RealtimePermissionGroupStore(db, SITE);
    await store.register('g-old', 1, [{ collection: STAFF, rule: null, fields: ['*'] }]);
    await store.register('g-now', 3, [{ collection: STAFF, rule: null, fields: ['name'] }]);
    await new RealtimePermissionGroupStore(db, OTHER_SITE).register('g-foreign', 3, [{ collection: STAFF, rule: null, fields: ['*'] }]);

    expect((await store.forCollection(STAFF, 3)).map((g) => g.groupKey)).toEqual(['g-now']);
    // Registering under version 3 pruned the version-1 group of this site only.
    const left = await db.select({ site: realtimePermissionGroups.siteId, key: realtimePermissionGroups.groupKey }).from(realtimePermissionGroups);
    expect(left.filter((r) => r.site === SITE).map((r) => r.key)).toEqual(['g-now']);
    expect(left.filter((r) => r.site === OTHER_SITE).map((r) => r.key)).toEqual(['g-foreign']);
    // Registering twice refreshes, it does not duplicate.
    await store.register('g-now', 3, [{ collection: STAFF, rule: null, fields: ['name'] }]);
    expect(await store.forCollection(STAFF, 3)).toHaveLength(1);
  });
});
