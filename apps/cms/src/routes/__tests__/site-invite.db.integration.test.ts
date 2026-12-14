import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { and, eq, inArray } from 'drizzle-orm';
import { organizations, sites, userSiteRemovals, userSites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';

import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { authRouter } from '../auth';
import { rolesRouter } from '../roles';
import { withTenant } from '../../middleware/tenant';
import { signInviteAcceptToken } from '../../services/auth/invite-accept';
import { signSiteJoinToken } from '../../services/auth/site-join';
import { provisionSite } from '../../services/site-provisioning';
import { siteJoinUrl } from '../../modules/email-identity/invite-link';

/**
 * A site invite no longer binds an existing account: its owner gets a join
 * link and joins only by accepting it (`POST /auth/site-invite`). Role
 * assignment (`POST /roles/:id/users`) only re-points the role of someone
 * already in the site.
 *
 * Skips without DATABASE_URL (see `__tests__/helpers/db-harness.ts`).
 */

const ORG = 'org_site_invite';
const SITE = 'site_site_invite';
const OTHER_SITE = 'site_site_invite_other';
const USER = 'user_site_invite';
const ADDRESS = 'site-invite@example.test';
const SECRET = 'site-invite-signing-test-only';

describe.skipIf(!hasDbIntegrationUrl)('POST /auth/site-invite (Postgres)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let ipSeq = 0;
  let memberRoleId: string;
  let otherSiteRoleId: string;

  const clean = async (): Promise<void> => {
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER_SITE]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(eq(users.id, USER));
  };

  const request = (path: string, body: unknown): Promise<Response> => {
    ipSeq += 1;
    return Promise.resolve(
      app.request(
        `/api/v1/${path}`,
        {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'X-Lumi-Site': SITE,
            'cf-connecting-ip': `198.51.100.${ipSeq % 250}`,
          },
          body: JSON.stringify(body),
        },
        { JWT_SECRET: SECRET } as AppEnv['Bindings'],
      ),
    );
  };

  const membership = async (siteId = SITE) => {
    const [row] = await db
      .select({ roleId: userSites.roleId })
      .from(userSites)
      .where(and(eq(userSites.userId, USER), eq(userSites.siteId, siteId)));
    return row;
  };

  const errorCode = async (res: Response) => ((await res.json()) as { errors: Array<{ code: string }> }).errors[0]?.code;

  beforeAll(async () => {
    db = await connectDbIntegration('site-invite');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() } as never);
      await next();
    });
    app.use('*', withTenant());
    app.route('/api/v1/auth', authRouter);
    app.route('/api/v1/roles', rolesRouter);
  });

  beforeEach(async () => {
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'Site invite' });
    ({ memberRoleId } = await provisionSite(db, { id: SITE, name: 'Site invite', displayTitle: 'Acme Docs', organizationId: ORG }));
    ({ memberRoleId: otherSiteRoleId } = await provisionSite(db, { id: OTHER_SITE, name: 'Other', organizationId: ORG }));
    // An existing, active account that belongs to another site only.
    await db.insert(users).values({ id: USER, email: ADDRESS, passwordHash: 'x', status: 'active' });
    await db.insert(userSites).values({ userId: USER, siteId: OTHER_SITE });
  });

  afterAll(async () => {
    if (db) await clean();
  });

  it('preview shows the site and joins nobody; accept joins with the invited role, once', async () => {
    const token = await signSiteJoinToken({ userId: USER, siteId: SITE, roleId: memberRoleId }, SECRET);

    const preview = await request('auth/site-invite', { token, action: 'preview' });
    expect(preview.status).toBe(200);
    expect(((await preview.json()) as { data: unknown }).data).toEqual({ siteName: 'Acme Docs', email: ADDRESS });
    expect(await membership()).toBeUndefined();

    const accept = await request('auth/site-invite', { token, action: 'accept' });
    expect(accept.status).toBe(200);
    expect(((await accept.json()) as { data: { status: string } }).data.status).toBe('joined');
    expect((await membership())?.roleId).toBe(memberRoleId);

    const again = await request('auth/site-invite', { token, action: 'accept' });
    expect(((await again.json()) as { data: { status: string } }).data.status).toBe('already_member');
  });

  it('a removal recorded after the link was minted voids it', async () => {
    const token = await signSiteJoinToken({ userId: USER, siteId: SITE, roleId: null }, SECRET);
    await db.insert(userSiteRemovals).values({ siteId: SITE, userId: USER, removedAt: new Date(Date.now() + 1000) });

    const res = await request('auth/site-invite', { token, action: 'accept' });
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('INVALID_TOKEN');
    expect(await membership()).toBeUndefined();
  });

  it("drops a role that is not the site's own", async () => {
    const token = await signSiteJoinToken({ userId: USER, siteId: SITE, roleId: otherSiteRoleId }, SECRET);
    expect((await request('auth/site-invite', { token, action: 'accept' })).status).toBe(200);
    expect((await membership())?.roleId).toBeNull();
  });

  it('refuses a deleted account and a token from another audience', async () => {
    const inviteToken = await signInviteAcceptToken({ userId: USER, siteId: SITE }, SECRET);
    expect((await request('auth/site-invite', { token: inviteToken, action: 'accept' })).status).toBe(400);

    await db.update(users).set({ status: 'deleted' }).where(eq(users.id, USER));
    const token = await signSiteJoinToken({ userId: USER, siteId: SITE, roleId: null }, SECRET);
    expect((await request('auth/site-invite', { token, action: 'accept' })).status).toBe(400);
    expect(await membership()).toBeUndefined();
  });

  it('builds a join link only for a trusted Studio origin', async () => {
    const base = {
      env: { JWT_SECRET: SECRET, CORS_ALLOWED_ORIGINS: 'https://studio.example.test' },
      requestUrl: 'https://api.example.test/api/v1/users/invite',
      siteId: SITE,
      userId: USER,
      roleId: null,
    };
    expect(await siteJoinUrl({ ...base, origin: 'https://studio.example.test' })).toMatch(
      /^https:\/\/studio\.example\.test\/accept-invite\?mode=join&token=/,
    );
    expect(await siteJoinUrl({ ...base, origin: 'https://evil.example.test' })).toBeNull();
  });

  it('POST /roles/:id/users no longer puts an account into the site', async () => {
    const res = await request(`roles/${memberRoleId}/users`, { userId: USER });
    expect(res.status).toBe(404);
    expect(await errorCode(res)).toBe('NOT_A_MEMBER');
    expect(await membership()).toBeUndefined();

    await db.insert(userSites).values({ userId: USER, siteId: SITE });
    const assigned = await request(`roles/${memberRoleId}/users`, { userId: USER });
    expect(assigned.status).toBe(201);
    expect((await membership())?.roleId).toBe(memberRoleId);

    const foreign = await request(`roles/${otherSiteRoleId}/users`, { userId: USER });
    expect(await errorCode(foreign)).toBe('ROLE_NOT_IN_SITE');
    expect((await membership())?.roleId).toBe(memberRoleId);
  });
});
