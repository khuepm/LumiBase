import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { roles, sites, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { SUBSCRIBER_SYSTEM_KEY, ensureSubscriberRole } from '../frontend-role';

const SITE = 'site_subscriber_role_race';

/** Concurrent provisioning must yield one subscriber role, never a unique-violation error. */
describe.skipIf(!hasDbIntegrationUrl)('ensureSubscriberRole — DB integration', () => {
  let db: Database;

  beforeAll(async () => {
    db = await connectDbIntegration('frontend-role');
  });
  afterAll(async () => {
    if (db) await db.delete(sites).where(eq(sites.id, SITE)).catch(() => undefined);
  });
  beforeEach(async () => {
    await db.delete(roles).where(eq(roles.siteId, SITE));
    await db.delete(sites).where(eq(sites.id, SITE));
    await db.insert(sites).values({ organizationId: sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`, id: SITE, name: SITE });
  });

  it('returns the same role to every concurrent caller', async () => {
    for (let round = 0; round < 5; round++) {
      await db.delete(roles).where(eq(roles.siteId, SITE));
      const ids = await Promise.all(Array.from({ length: 8 }, () => ensureSubscriberRole(db, SITE)));
      expect(new Set(ids).size).toBe(1);
      const rows = await db.select({ id: roles.id }).from(roles).where(and(eq(roles.siteId, SITE), eq(roles.systemKey, SUBSCRIBER_SYSTEM_KEY)));
      expect(rows.map((r) => r.id)).toEqual([ids[0]]);
    }
  });

  it('still refuses an operator role that holds the name without the system key', async () => {
    await db.insert(roles).values({ siteId: SITE, key: 'members', name: 'Subscriber', adminAccess: true, appAccess: true });
    await expect(ensureSubscriberRole(db, SITE)).rejects.toBeTruthy();
  });
});
