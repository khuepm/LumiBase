import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { organizationMembers, organizations, sites, userSites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';

import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { authRouter } from '../auth';
import { withTenant } from '../../middleware/tenant';
import { hashPassword, verifyPassword } from '../../services/auth/password';
import { provisionSite } from '../../services/site-provisioning';
import { signInviteAcceptToken, verifyInviteAcceptToken } from '../../services/auth/invite-accept';
import { signPasswordResetToken } from '../../services/auth/password-reset';
import { inviteAcceptUrl } from '../../modules/email-identity/invite-link';

/**
 * Invited teammates could never sign in: an invite creates the account
 * `invited` with no password, and login plus `/forgot-password` both require
 * an `active` account with a password. `POST /auth/accept-invite` consumes the
 * link from the invite email, sets the first password and activates the
 * account — once.
 *
 * Skips without DATABASE_URL (see `__tests__/helpers/db-harness.ts`).
 */

const ORG = 'org_accept_invite';
const SITE = 'site_accept_invite';
const OTHER_SITE = 'site_accept_invite_other';
const USER = 'user_accept_invite';
const ADDRESS = 'accept-invite@example.test';
const SECRET = 'accept-invite-signing-test-only';
const PASSWORD = 'Invited-Teammate-Pass-42!';

describe.skipIf(!hasDbIntegrationUrl)('POST /auth/accept-invite (Postgres)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let ipSeq = 0;

  const clean = async (): Promise<void> => {
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER_SITE]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(eq(users.id, USER));
  };

  const post = (path: string, body: unknown): Promise<Response> => {
    ipSeq += 1;
    return Promise.resolve(
      app.request(
        `/api/v1/auth/${path}`,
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

  const readUser = async () => {
    const [row] = await db
      .select({ status: users.status, passwordHash: users.passwordHash, firstName: users.firstName })
      .from(users)
      .where(eq(users.id, USER));
    return row;
  };

  const insertPlaceholder = async () => {
    // What an invite writes: the placeholder account plus its site membership.
    await db.insert(users).values({ id: USER, email: ADDRESS, externalId: 'shadow_accept_invite', status: 'invited' });
    await db.insert(userSites).values({ userId: USER, siteId: SITE });
  };

  beforeAll(async () => {
    db = await connectDbIntegration('accept-invite');
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache: new MemoryCacheProvider(), rateLimiter: new MemoryRateLimiter() } as never);
      await next();
    });
    app.use('*', withTenant());
    app.route('/api/v1/auth', authRouter);
  });

  beforeEach(async () => {
    await clean();
    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'Accept invite' });
    await provisionSite(db, { id: SITE, name: 'Accept invite site', organizationId: ORG });
    await provisionSite(db, { id: OTHER_SITE, name: 'Other site', organizationId: ORG });
  });

  afterAll(async () => {
    if (db) await clean();
  });

  it('sets the first password, activates the account, and the invitee can sign in', async () => {
    await insertPlaceholder();
    const token = await signInviteAcceptToken({ userId: USER, siteId: SITE }, SECRET);

    const res = await post('accept-invite', { token, password: PASSWORD, firstName: 'Ada' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { status: string; email: string } };
    expect(body.data.status).toBe('accepted');
    expect(body.data.email).toBe(ADDRESS);

    const after = await readUser();
    expect(after?.status).toBe('active');
    expect(after?.firstName).toBe('Ada');
    expect(await verifyPassword(PASSWORD, after?.passwordHash ?? '')).toBe(true);

    const login = await post('login', { email: ADDRESS, password: PASSWORD });
    expect(login.status).toBe(200);
  });

  it('is single use: a replayed link is refused and the password stays', async () => {
    await insertPlaceholder();
    const token = await signInviteAcceptToken({ userId: USER, siteId: SITE }, SECRET);
    expect((await post('accept-invite', { token, password: PASSWORD })).status).toBe(200);

    const replay = await post('accept-invite', { token, password: 'Someone-Else-Pass-77!' });
    expect(replay.status).toBe(400);
    expect(((await replay.json()) as { errors: Array<{ code: string }> }).errors[0]?.code).toBe('INVALID_TOKEN');
    expect(await verifyPassword(PASSWORD, (await readUser())?.passwordHash ?? '')).toBe(true);
  });

  it('never takes over a self-registration or an active account', async () => {
    await db.insert(users).values({
      id: USER,
      email: ADDRESS,
      passwordHash: await hashPassword('Registrant-Own-Pass-1!'),
      status: 'invited',
    });
    const token = await signInviteAcceptToken({ userId: USER, siteId: SITE }, SECRET);
    expect((await post('accept-invite', { token, password: PASSWORD })).status).toBe(400);
    expect((await readUser())?.status).toBe('invited');

    await db.update(users).set({ status: 'active' }).where(eq(users.id, USER));
    expect((await post('accept-invite', { token, password: PASSWORD })).status).toBe(400);
  });

  it('refuses a token from another audience and a weak password', async () => {
    await insertPlaceholder();
    const resetToken = await signPasswordResetToken({ userId: USER, siteId: SITE }, SECRET);
    expect((await post('accept-invite', { token: resetToken, password: PASSWORD })).status).toBe(400);

    const token = await signInviteAcceptToken({ userId: USER, siteId: SITE }, SECRET);
    const weak = await post('accept-invite', { token, password: 'short' });
    expect(weak.status).toBe(400);
    expect((await readUser())?.status).toBe('invited');
  });

  it('builds an accept link only for a pending invitee and a trusted Studio origin', async () => {
    await insertPlaceholder();
    const base = {
      db,
      systemDb: db,
      env: { JWT_SECRET: SECRET, CORS_ALLOWED_ORIGINS: 'https://studio.example.test' },
      requestUrl: 'https://api.example.test/api/v1/users/invite',
      siteId: SITE,
      userId: USER,
    };

    const link = await inviteAcceptUrl({ ...base, origin: 'https://studio.example.test' });
    expect(link?.url).toMatch(/^https:\/\/studio\.example\.test\/accept-invite\?token=/);
    // Site-only placeholder: the site's own template may carry the link.
    expect(link?.builtInOnly).toBe(false);

    // Once the account also belongs to another site, the link is built-in mail only.
    await db.insert(userSites).values({ userId: USER, siteId: OTHER_SITE });
    expect((await inviteAcceptUrl({ ...base, origin: 'https://studio.example.test' }))?.builtInOnly).toBe(true);
    await db.delete(userSites).where(eq(userSites.siteId, OTHER_SITE));

    expect(await inviteAcceptUrl({ ...base, origin: 'https://evil.example.test' })).toBeNull();
    expect(await inviteAcceptUrl({ ...base, origin: undefined })).toBeNull();

    await db.update(users).set({ status: 'active', passwordHash: 'x' }).where(eq(users.id, USER));
    expect(await inviteAcceptUrl({ ...base, origin: 'https://studio.example.test' })).toBeNull();
  });

  /**
   * Every way an account reaches beyond the site (`reachesBeyondSite`): the
   * link must skip the site's own template, and a link minted while the
   * account was site-only must stop working once it reaches further.
   */
  const reaches: Array<[string, () => Promise<void>]> = [
    ['a membership on another site', async () => {
      await db.insert(userSites).values({ userId: USER, siteId: OTHER_SITE });
    }],
    ['an organization membership', async () => {
      await db.insert(organizationMembers).values({ userId: USER, organizationId: ORG, role: 'member' });
    }],
    ['the bootstrap account', async () => {
      await db.update(users).set({ isBootstrap: true }).where(eq(users.id, USER));
    }],
  ];

  describe.each(reaches)('an account that reaches beyond the site through %s', (_label, reachFurther) => {
    // One bootstrap account per instance: lend the slot for the test, then give it back.
    let lentBootstrap: string | undefined;
    beforeEach(async () => {
      const [holder] = await db.select({ id: users.id }).from(users).where(eq(users.isBootstrap, true)).limit(1);
      lentBootstrap = holder && holder.id !== USER ? holder.id : undefined;
      if (lentBootstrap) await db.update(users).set({ isBootstrap: false }).where(eq(users.id, lentBootstrap));
    });
    afterEach(async () => {
      await db.update(users).set({ isBootstrap: false }).where(eq(users.id, USER));
      if (lentBootstrap) await db.update(users).set({ isBootstrap: true }).where(eq(users.id, lentBootstrap));
    });

    it('gets a built-in-mail-only link whose token says so, and can accept it', async () => {
      await insertPlaceholder();
      await reachFurther();
      const link = await inviteAcceptUrl({
        db,
        systemDb: db,
        env: { JWT_SECRET: SECRET, CORS_ALLOWED_ORIGINS: 'https://studio.example.test' },
        requestUrl: 'https://api.example.test/api/v1/users/invite',
        siteId: SITE,
        userId: USER,
        origin: 'https://studio.example.test',
      });
      expect(link?.builtInOnly).toBe(true);
      const token = new URL(link!.url).searchParams.get('token')!;
      expect(await verifyInviteAcceptToken(token, SECRET)).toEqual({ userId: USER, siteId: SITE, beyondSite: true });

      const accepted = await post('accept-invite', { token, password: PASSWORD });
      expect(accepted.status).toBe(200);
      expect((await readUser())?.status).toBe('active');
    });

    it('refuses a link minted while the account was site-only', async () => {
      await insertPlaceholder();
      // Minted while the account was site-only: it may have passed through the
      // site's own template, so it no longer opens an account that reaches further.
      const siteOnly = await signInviteAcceptToken({ userId: USER, siteId: SITE }, SECRET);
      await reachFurther();

      const refused = await post('accept-invite', { token: siteOnly, password: PASSWORD });
      expect(refused.status).toBe(400);
      expect(((await refused.json()) as { errors: Array<{ code: string }> }).errors[0]?.code).toBe('INVALID_TOKEN');
      const after = await readUser();
      expect(after?.status).toBe('invited');
      expect(after?.passwordHash).toBeNull();
    });
  });
});
