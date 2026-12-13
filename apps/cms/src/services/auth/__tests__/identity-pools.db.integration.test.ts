import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray, like, sql } from 'drizzle-orm';
import { identityPools, sites, userIdentities, userSites, users, type Database } from '@lumibase/database';

import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { isEmailIdentityConflict } from '../../../modules/email-identity/service';
import { findUserByEmail, resolveRealmPool } from '../identity-pool';

/**
 * Identity pools (#1202) against real Postgres (migration 0080): per-pool
 * unique indexes, the `user_identities.pool_id` trigger + composite FK, the
 * membership compatibility trigger, the immutable `users.pool_id`, and the
 * refused site pool change.
 *
 * Every row is tagged `ipit` (ids, sites, pools, the `ip-it.test` domain), so
 * cleanup never touches another suite's data.
 */

const DOMAIN = 'ip-it.test';
const POOL_1 = 'pool_ipit_1';
const POOL_2 = 'pool_ipit_2';
const SITE_PLAIN = 'site_ipit_plain';
const SITE_P1 = 'site_ipit_p1';
const SITE_P2 = 'site_ipit_p2';
const ALL_SITES = [SITE_PLAIN, SITE_P1, SITE_P2];

/** SQLSTATE and constraint of a (possibly wrapped) driver error. */
function pgError(err: unknown): { code?: string; constraint?: string } {
  for (let e: unknown = err, depth = 0; e && typeof e === 'object' && depth < 4; depth += 1) {
    const rec = e as Record<string, unknown>;
    if (typeof rec.code === 'string') {
      return { code: rec.code, constraint: (rec.constraint_name ?? rec.constraint) as string | undefined };
    }
    e = rec.cause;
  }
  return {};
}

describe.skipIf(!hasDbIntegrationUrl)('Identity pools — DB integration', () => {
  let db: Database;

  async function cleanup(): Promise<void> {
    await db.delete(userSites).where(inArray(userSites.siteId, ALL_SITES));
    await db.execute(sql`DELETE FROM lumibase_users WHERE lower(email) LIKE ${`%@${DOMAIN}`}`);
    await db.delete(sites).where(inArray(sites.id, ALL_SITES));
    await db.delete(identityPools).where(like(identityPools.id, 'pool_ipit_%'));
  }

  async function addUser(local: string, extra: Partial<typeof users.$inferInsert> = {}) {
    const [row] = await db
      .insert(users)
      .values({ email: `${local}@${DOMAIN}`, status: 'active', ...extra })
      .returning({ id: users.id, poolId: users.poolId });
    return row!;
  }

  const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);

  beforeAll(async () => {
    db = await connectDbIntegration('identity-pools');
    await cleanup();
  });

  afterAll(async () => {
    if (db) await cleanup();
  });

  beforeEach(async () => {
    await cleanup();
    await db.insert(identityPools).values([{ id: POOL_1, name: 'IPIT 1' }, { id: POOL_2, name: 'IPIT 2' }]);
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE_PLAIN, name: 'IPIT plain' },
      { organizationId: org, id: SITE_P1, name: 'IPIT p1', endUserPoolId: POOL_1 },
      { organizationId: org, id: SITE_P2, name: 'IPIT p2', endUserPoolId: POOL_2 },
    ]);
  });

  it('the migration seeded the default pool, and a row written without a pool lands in it', async () => {
    const [pool] = await db.select().from(identityPools).where(eq(identityPools.id, '__default__'));
    expect(pool).toBeDefined();
    expect((await addUser('legacy')).poolId).toBe('__default__');
  });

  it('the same address registers independently in each pool, once per pool', async () => {
    const staff = await addUser('alice');
    const p1 = await addUser('alice', { poolId: POOL_1 });
    const p2 = await addUser('Alice', { poolId: POOL_2 });
    expect(new Set([staff.id, p1.id, p2.id]).size).toBe(3);

    const dup = await failure(addUser('ALICE', { poolId: POOL_1 }));
    expect(isEmailIdentityConflict(dup)).toBe(true);
    expect(pgError(dup).constraint).toBe('users_pool_email_lower_unique');

    // Lookups resolve each pool to its own account.
    expect((await findUserByEmail(db, POOL_1, `alice@${DOMAIN}`))?.id).toBe(p1.id);
    expect((await findUserByEmail(db, '__default__', `alice@${DOMAIN}`))?.id).toBe(staff.id);
  });

  it('external_id is unique per pool', async () => {
    await addUser('x1', { externalId: 'ipit-ext-1' });
    await addUser('x2', { externalId: 'ipit-ext-1', poolId: POOL_1 });
    const dup = await failure(addUser('x3', { externalId: 'ipit-ext-1', poolId: POOL_1 }));
    expect(pgError(dup)).toMatchObject({ code: '23505', constraint: 'users_pool_external_id_unique' });
  });

  it('user_identities inherits the pool of its user; (issuer, subject) is unique per pool', async () => {
    const staff = await addUser('soc');
    const end = await addUser('soc', { poolId: POOL_1 });
    const end2 = await addUser('soc2', { poolId: POOL_1 });
    const issuer = 'https://ipit.example/issuer';
    await db.insert(userIdentities).values({ userId: staff.id, issuer, subject: 's-1' });
    await db.insert(userIdentities).values({ userId: end.id, issuer, subject: 's-1' });
    const rows = await db.select({ userId: userIdentities.userId, poolId: userIdentities.poolId }).from(userIdentities).where(eq(userIdentities.issuer, issuer));
    expect(Object.fromEntries(rows.map((r) => [r.userId, r.poolId]))).toEqual({ [staff.id]: '__default__', [end.id]: POOL_1 });

    const dup = await failure(db.insert(userIdentities).values({ userId: end2.id, issuer, subject: 's-1' }));
    expect(pgError(dup)).toMatchObject({ code: '23505', constraint: 'user_identities_pool_issuer_subject_unique' });
    // A pool written explicitly is replaced by the account's own pool (trigger)...
    await db.insert(userIdentities).values({ userId: end2.id, issuer, subject: 's-2', poolId: POOL_2 });
    const [fixed] = await db.select({ poolId: userIdentities.poolId }).from(userIdentities).where(eq(userIdentities.subject, 's-2'));
    expect(fixed?.poolId).toBe(POOL_1);
    // ...and moving an identity to another pool is refused by the composite FK.
    const forged = await failure(db.update(userIdentities).set({ poolId: POOL_2 }).where(eq(userIdentities.subject, 's-2')));
    expect(pgError(forged)).toMatchObject({ code: '23503', constraint: 'lumibase_user_identities_user_pool_fk' });
  });

  it("an account's pool never changes", async () => {
    const u = await addUser('stuck', { poolId: POOL_1 });
    const err = await failure(db.update(users).set({ poolId: POOL_2 }).where(eq(users.id, u.id)));
    expect(pgError(err)).toMatchObject({ code: '23514', constraint: 'users_pool_immutable' });
  });

  it('membership must be pool compatible: an end user joins only sites of its own pool', async () => {
    const end = await addUser('member', { poolId: POOL_1 });
    await db.insert(userSites).values({ userId: end.id, siteId: SITE_P1 });
    for (const siteId of [SITE_P2, SITE_PLAIN]) {
      const err = await failure(db.insert(userSites).values({ userId: end.id, siteId }));
      expect(pgError(err)).toMatchObject({ code: '23514', constraint: 'user_sites_pool_compatible' });
    }
    // Moving the membership to another site is refused the same way.
    const moved = await failure(db.update(userSites).set({ siteId: SITE_P2 }).where(eq(userSites.userId, end.id)));
    expect(pgError(moved).code).toBe('23514');
    // Staff (default pool) may join any site.
    const staff = await addUser('staffer');
    await db.insert(userSites).values(ALL_SITES.map((siteId) => ({ userId: staff.id, siteId })));
  });

  it('staff and an end user share an address on the same strict site', async () => {
    await db.update(sites).set({ emailIdentityStrict: true }).where(eq(sites.id, SITE_P1));
    const staff = await addUser('shared');
    const end = await addUser('shared', { poolId: POOL_1 });
    await db.insert(userSites).values([{ userId: staff.id, siteId: SITE_P1 }, { userId: end.id, siteId: SITE_P1 }]);
    const keys = await db.select({ key: userSites.identityKey }).from(userSites).where(eq(userSites.siteId, SITE_P1));
    expect(new Set(keys.map((k) => k.key)).size).toBe(2);
    // Two aliases in the same pool still collide on the strict site.
    const alias = await addUser('shared+x', { poolId: POOL_1 });
    const err = await failure(db.insert(userSites).values({ userId: alias.id, siteId: SITE_P1 }));
    expect(isEmailIdentityConflict(err)).toBe(true);
  });

  it('a site pool change is refused while end users of another pool are members', async () => {
    const end = await addUser('stranded', { poolId: POOL_1 });
    await db.insert(userSites).values({ userId: end.id, siteId: SITE_P1 });
    for (const target of [POOL_2, null]) {
      const err = await failure(db.update(sites).set({ endUserPoolId: target }).where(eq(sites.id, SITE_P1)));
      expect(pgError(err)).toMatchObject({ code: '23514', constraint: 'user_sites_pool_compatible' });
    }
    await db.delete(userSites).where(eq(userSites.userId, end.id));
    await db.update(sites).set({ endUserPoolId: POOL_2 }).where(eq(sites.id, SITE_P1));
    // The default pool is spelled null, never by its id.
    const named = await failure(db.update(sites).set({ endUserPoolId: '__default__' }).where(eq(sites.id, SITE_P1)));
    expect(pgError(named)).toMatchObject({ code: '23514', constraint: 'sites_end_user_pool_not_default' });
  });

  it('realm resolution reads the site column', async () => {
    expect(await resolveRealmPool(db, SITE_PLAIN, 'frontend')).toMatchObject({ poolId: '__default__', pooled: false });
    expect(await resolveRealmPool(db, SITE_P1, undefined)).toMatchObject({ poolId: POOL_1, pooled: true });
    expect(await resolveRealmPool(db, SITE_P1, 'studio')).toMatchObject({ poolId: '__default__', pooled: true });
  });
});
