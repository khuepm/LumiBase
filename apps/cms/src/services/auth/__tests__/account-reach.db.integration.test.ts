import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { eq, inArray } from 'drizzle-orm';
import { organizationMembers, organizations, refreshTokens, sites, userSites, users, type Database } from '@lumibase/database';

import { connectDbIntegration, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { provisionSite } from '../../site-provisioning';
import { accountReach } from '../account-reach';
import { issueRefreshToken, revokeAllRefreshTokensEverywhere } from '../refresh-token';

/**
 * The queries behind tenant-scoped account links, on Postgres. The route
 * behaviour is covered by `routes/__tests__/auth-reset-tenant-scope.test.ts`.
 *
 * Skips without DATABASE_URL (see `__tests__/helpers/db-harness.ts`).
 */

const ORG_A = 'org_reach_a';
const ORG_B = 'org_reach_b';
const SITE_A = 'site_reach_a';
const SITE_B = 'site_reach_b';
const USER = 'user_reach';

describe.skipIf(!hasDbIntegrationUrl)('account reach (Postgres)', () => {
  let db: Database;
  const reach = (siteId: string, isBootstrap = false) => accountReach(db, { id: USER, isBootstrap }, siteId);

  const clean = async (): Promise<void> => {
    await db.delete(sites).where(inArray(sites.id, [SITE_A, SITE_B]));
    await db.delete(organizations).where(inArray(organizations.id, [ORG_A, ORG_B]));
    await db.delete(users).where(eq(users.id, USER));
  };

  beforeAll(async () => {
    db = await connectDbIntegration('account-reach');
  });

  beforeEach(async () => {
    await clean();
    await db.insert(organizations).values([ORG_A, ORG_B].map((id) => ({ id, slug: id, name: id })));
    await provisionSite(db, { id: SITE_A, name: 'Reach A', organizationId: ORG_A });
    await provisionSite(db, { id: SITE_B, name: 'Reach B', organizationId: ORG_B });
    await db.insert(users).values({ id: USER, email: 'reach@example.test', passwordHash: 'x', status: 'active' });
  });

  afterAll(async () => {
    if (db) await clean();
  });

  it('follows memberships, organization roles and the bootstrap flag', async () => {
    expect(await reach(SITE_A)).toBe('none');
    expect(await reach(SITE_A, true)).toBe('instance');
    expect(await accountReach(db, undefined, SITE_A)).toBe('none');

    await db.insert(userSites).values({ userId: USER, siteId: SITE_A });
    expect(await reach(SITE_A)).toBe('site');
    expect(await reach(SITE_B)).toBe('none');

    await db.insert(organizationMembers).values({ organizationId: ORG_B, userId: USER, role: 'admin' });
    expect(await reach(SITE_A)).toBe('instance');
    expect(await reach(SITE_B)).toBe('instance');
  });

  it('revokes refresh tokens on every site', async () => {
    for (const siteId of [SITE_A, SITE_B]) {
      await issueRefreshToken(db, { siteId, userId: USER, audience: 'studio' }, undefined);
    }
    await revokeAllRefreshTokensEverywhere(db, USER);
    const rows = await db.select({ revokedAt: refreshTokens.revokedAt }).from(refreshTokens).where(eq(refreshTokens.userId, USER));
    expect(rows).toHaveLength(2);
    expect(rows.every((row) => row.revokedAt !== null)).toBe(true);
  });
});
