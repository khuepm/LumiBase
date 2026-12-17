import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray, sql } from 'drizzle-orm';
import { sites, userSites, users, type Database } from '@lumibase/database';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { AccessService } from '../access-service';

/**
 * `AccessService.updateUser` is the `updateUser` AI skill's write path. It
 * acts for an administrator of the site, so it follows the admin rules of
 * `PATCH /users/:id` (#1250, item 22): it records `admin` on a suspension,
 * lifts only an administrator's suspension, never revives a deleted account,
 * and reaches only members of its own site.
 */

const SITE_A = 'ausu-site-a';
const SITE_B = 'ausu-site-b';
const DOMAIN = 'ausu.test';

describe.skipIf(!hasDbIntegrationUrl)('AccessService.updateUser — DB integration', () => {
  let db: Database;

  async function cleanup(): Promise<void> {
    await db.delete(userSites).where(inArray(userSites.siteId, [SITE_A, SITE_B]));
    await db.execute(sql`DELETE FROM lumibase_users WHERE lower(email) LIKE ${`%@${DOMAIN}`}`);
    await db.delete(sites).where(inArray(sites.id, [SITE_A, SITE_B]));
  }

  async function member(email: string, siteId: string, patch: Partial<typeof users.$inferInsert> = {}): Promise<string> {
    const [u] = await db.insert(users).values({ email, status: 'active', ...patch }).returning({ id: users.id });
    await db.insert(userSites).values({ userId: u!.id, siteId });
    return u!.id;
  }

  const row = async (id: string) =>
    (await db.select({ status: users.status, suspendedBy: users.suspendedBy }).from(users).where(eq(users.id, id)))[0]!;

  const service = (siteId: string) => new AccessService({ db, siteId });

  beforeAll(async () => {
    db = await connectDbIntegration('access-service-update-user');
    await cleanup();
  });
  afterAll(async () => {
    if (db) await cleanup();
  });
  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE_A, name: 'AUSU A' },
      { organizationId: org, id: SITE_B, name: 'AUSU B' },
    ]);
  });

  it('records admin as the source of a suspension it makes, and lifts it', async () => {
    const id = await member(`a@${DOMAIN}`, SITE_A);
    await service(SITE_A).updateUser(id, { status: 'suspended' });
    expect(await row(id)).toEqual({ status: 'suspended', suspendedBy: 'admin' });
    await service(SITE_A).updateUser(id, { status: 'active' });
    expect(await row(id)).toEqual({ status: 'active', suspendedBy: null });
  });

  it.each(['directory_sync', 'anomaly'] as const)('does not lift a %s suspension', async (source) => {
    const id = await member(`${source}@${DOMAIN}`, SITE_A, { status: 'suspended', suspendedBy: source });
    await expect(service(SITE_A).updateUser(id, { status: 'active' })).rejects.toThrow(/SUSPENSION_SOURCE_MISMATCH/);
    expect(await row(id)).toEqual({ status: 'suspended', suspendedBy: source });
  });

  it('never revives a deleted account', async () => {
    const id = await member(`del@${DOMAIN}`, SITE_A, { status: 'deleted' });
    await expect(service(SITE_A).updateUser(id, { status: 'active' })).rejects.toThrow(/ACCOUNT_DELETED/);
    expect((await row(id)).status).toBe('deleted');
  });

  it('reaches only a member of its own site', async () => {
    const id = await member(`other@${DOMAIN}`, SITE_B);
    await expect(service(SITE_A).updateUser(id, { status: 'suspended' })).rejects.toThrow(/NOT_FOUND/);
    expect((await row(id)).status).toBe('active');
  });
});
