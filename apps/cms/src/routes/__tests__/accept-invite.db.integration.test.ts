import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray } from 'drizzle-orm';
import { organizations, sites, userSites, users, type Database } from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';

import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import { authRouter } from '../auth';
import { withTenant } from '../../middleware/tenant';
import { hashPassword, verifyPassword } from '../../services/auth/password';
import { provisionSite } from '../../services/site-provisioning';
import { signInviteAcceptToken } from '../../services/auth/invite-accept';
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
const USER = 'user_accept_invite';
const ADDRESS = 'accept-invite@example.test';
const SECRET = 'accept-invite-signing-test-only';
const PASSWORD = 'Invited-Teammate-Pass-42!';

describe.skipIf(!hasDbIntegrationUrl)('POST /auth/accept-invite (Postgres)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let ipSeq = 0;

  const clean = async (): Promise<void> => {
    await db.delete(sites).where(inArray(sites.id, [SITE]));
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
      env: { JWT_SECRET: SECRET, CORS_ALLOWED_ORIGINS: 'https://studio.example.test' },
      requestUrl: 'https://api.example.test/api/v1/users/invite',
      siteId: SITE,
      userId: USER,
    };

    const url = await inviteAcceptUrl({ ...base, origin: 'https://studio.example.test' });
    expect(url).toMatch(/^https:\/\/studio\.example\.test\/accept-invite\?token=/);

    expect(await inviteAcceptUrl({ ...base, origin: 'https://evil.example.test' })).toBeNull();
    expect(await inviteAcceptUrl({ ...base, origin: undefined })).toBeNull();

    await db.update(users).set({ status: 'active', passwordHash: 'x' }).where(eq(users.id, USER));
    expect(await inviteAcceptUrl({ ...base, origin: 'https://studio.example.test' })).toBeNull();
  });
});
