import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { Hono } from 'hono';
import { SignJWT } from 'jose';
import { eq, inArray } from 'drizzle-orm';
import {
  apiKeys,
  organizationMembers,
  organizations,
  refreshTokens,
  scimTokens,
  sites,
  userPasskeys,
  userSites,
  userMetadata,
  userTotpRecoveryCodes,
  users,
  type Database,
} from '@lumibase/database';
import { MemoryCacheProvider, MemoryRateLimiter } from '@lumibase/runtime';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';
import type { AppEnv } from '../../env';
import { withAuth } from '../../middleware/auth';
import { withTenant } from '../../middleware/tenant';
import { hashPassword } from '../../services/auth/password';
import { issueRefreshToken } from '../../services/auth/refresh-token';
import { normalizeRecoveryCode } from '../../services/auth/totp';
import { provisionSite } from '../../services/site-provisioning';
import { isInviteBindable } from '../../modules/email-identity/invite';
import { accountDeletionRouter } from '../account-deletion';
import { authRouter } from '../auth';
import { scimRouter } from '../scim';
import { usersRouter } from '../users';

/**
 * Self-service account deletion (#1049) against real PostgreSQL, through the
 * real `withTenant` + `withAuth` chain: re-auth, the last-owner / last-admin
 * guards, the credential sweep across every site, and that the deleted
 * account can no longer authenticate by any route.
 */

const ORG = 'org_1049_del';
const SITE = 'site_1049_del';
const OTHER = 'site_1049_del_b';
const ADMIN = 'usr_1049_admin';
const MEMBER = 'usr_1049_member';
const SSO = 'usr_1049_sso';
const CO_OWNER = 'usr_1049_coowner';
const ALL_USERS = [ADMIN, MEMBER, SSO, CO_OWNER];
const email = (id: string) => `${id}@example.test`;
const password = 'Account-Deletion-Test-1049!';
const secret = 'account-deletion-signing-test-only';
const RECOVERY = 'ABCD-EFGH-JKLM';

describe.skipIf(!hasDbIntegrationUrl)('self-service account deletion (real PostgreSQL)', () => {
  let db: Database;
  let app: Hono<AppEnv>;
  let passwordHash: string;

  const tokenFor = (userId: string) =>
    new SignJWT({ userId, siteId: SITE, email: email(userId), tokenVersion: 0 })
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience('studio')
      .setIssuedAt()
      .setExpirationTime('1h')
      .sign(new TextEncoder().encode(secret));

  const call = async (userId: string, method: string, path = '', body?: unknown) =>
    app.request(
      `/api/v1/me/delete${path}`,
      {
        method,
        headers: {
          authorization: `Bearer ${await tokenFor(userId)}`,
          'content-type': 'application/json',
          'X-Lumi-Site': SITE,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      { JWT_SECRET: secret } as AppEnv['Bindings'],
    );

  const errorCodes = async (res: Response) =>
    ((await res.json()) as { errors?: Array<{ code: string }> }).errors?.map((e) => e.code) ?? [];

  const statusOf = async (userId: string) =>
    (await db.select({ status: users.status, tokenVersion: users.tokenVersion }).from(users)
      .where(eq(users.id, userId)))[0];

  async function cleanup() {
    await db.delete(sites).where(inArray(sites.id, [SITE, OTHER]));
    await db.delete(organizations).where(eq(organizations.id, ORG));
    await db.delete(users).where(inArray(users.id, ALL_USERS));
  }

  beforeAll(async () => {
    db = await connectDbIntegration('account-deletion');
    passwordHash = await hashPassword(password);
  });

  beforeEach(async () => {
    await cleanup();
    const cache = new MemoryCacheProvider();
    const rateLimiter = new MemoryRateLimiter();
    app = new Hono<AppEnv>();
    app.use('*', async (c, next) => {
      c.set('db', db);
      c.set('runtime', { cache, rateLimiter } as never);
      await next();
    });
    app.use('*', withTenant());
    app.use('/api/v1/me/*', withAuth());
    app.route('/api/v1/me/delete', accountDeletionRouter);
    app.route('/api/v1/auth', authRouter);
    // Only the deleted-is-terminal rule is under test on these two mounts.
    app.use('/api/v1/users/*', withAuth());
    app.route('/api/v1/users', usersRouter);
    app.route('/scim/v2', scimRouter);

    await db.insert(organizations).values({ id: ORG, slug: ORG, name: 'Deletion 1049' });
    await db.insert(users).values([
      { id: ADMIN, email: email(ADMIN), status: 'active', passwordHash },
      { id: MEMBER, email: email(MEMBER), status: 'active', passwordHash },
      { id: SSO, email: email(SSO), status: 'active', externalId: 'idp|1049' },
    ]);
    await db.insert(organizationMembers).values({ userId: ADMIN, organizationId: ORG, role: 'owner' });
    const site = await provisionSite(db, { id: SITE, name: 'Deletion', organizationId: ORG, creatorUserId: ADMIN });
    const other = await provisionSite(db, { id: OTHER, name: 'Deletion B', organizationId: ORG });
    await db.insert(userSites).values([
      { userId: MEMBER, siteId: SITE, roleId: site.memberRoleId },
      { userId: MEMBER, siteId: OTHER, roleId: other.memberRoleId },
      { userId: SSO, siteId: SITE, roleId: site.memberRoleId },
    ]);
  });

  afterAll(async () => {
    if (db) await cleanup();
  });

  it('preflight reports what re-auth is needed and what blocks deletion', async () => {
    const member = await call(MEMBER, 'GET');
    expect(member.status).toBe(200);
    expect(((await member.json()) as { data: unknown }).data).toEqual({
      email: email(MEMBER),
      password: true,
      secondFactors: [],
      recoveryCodes: false,
      blockers: [],
      reauthAvailable: true,
    });

    const admin = (await (await call(ADMIN, 'GET')).json()) as { data: { blockers: unknown } };
    expect(admin.data.blockers).toEqual([
      { code: 'LAST_ORGANIZATION_OWNER', ids: [ORG] },
      { code: 'LAST_SITE_ADMIN', ids: [SITE] },
    ]);

    const sso = (await (await call(SSO, 'GET')).json()) as { data: { password: boolean; reauthAvailable: boolean } };
    expect(sso.data).toMatchObject({ password: false, reauthAvailable: false });
  });

  it('rejects a wrong password with 401 and changes nothing', async () => {
    const res = await call(MEMBER, 'POST', '', { confirmEmail: email(MEMBER), password: 'not-the-password' });
    expect(res.status).toBe(401);
    expect(await errorCodes(res)).toEqual(['INVALID_CREDENTIALS']);
    expect(await statusOf(MEMBER)).toEqual({ status: 'active', tokenVersion: 0 });
  });

  it('rejects a typed email that does not match the account with 400', async () => {
    const res = await call(MEMBER, 'POST', '', { confirmEmail: email(ADMIN), password });
    expect(res.status).toBe(400);
    expect(await errorCodes(res)).toEqual(['EMAIL_CONFIRMATION_MISMATCH']);
    expect((await statusOf(MEMBER))!.status).toBe('active');
  });

  it('requires the enrolled second factor', async () => {
    await db.insert(userPasskeys).values({
      userId: MEMBER, credentialId: 'cred-1049', publicKey: 'pk', name: 'Key', rpId: 'localhost',
    });
    const res = await call(MEMBER, 'POST', '', { confirmEmail: email(MEMBER), password });
    expect(res.status).toBe(401);
    expect(await errorCodes(res)).toEqual(['SECOND_FACTOR_REQUIRED']);
    expect((await statusOf(MEMBER))!.status).toBe('active');
  });

  it('blocks the last organization owner and last site admin with 409 until another active owner exists', async () => {
    const blocked = await call(ADMIN, 'POST', '', { confirmEmail: email(ADMIN), password });
    expect(blocked.status).toBe(409);
    expect(await errorCodes(blocked)).toEqual(['LAST_ORGANIZATION_OWNER', 'LAST_SITE_ADMIN']);

    // A suspended co-owner is not someone who can take over.
    await db.insert(users).values({ id: CO_OWNER, email: email(CO_OWNER), status: 'suspended' });
    await db.insert(organizationMembers).values({ userId: CO_OWNER, organizationId: ORG, role: 'owner' });
    expect((await call(ADMIN, 'POST', '', { confirmEmail: email(ADMIN), password })).status).toBe(409);

    // An active co-owner owns the organization and inherits site administration.
    await db.update(users).set({ status: 'active' }).where(eq(users.id, CO_OWNER));
    const ok = await call(ADMIN, 'POST', '', { confirmEmail: email(ADMIN), password });
    expect(ok.status).toBe(200);
    expect((await statusOf(ADMIN))!.status).toBe('deleted');
  });

  it('refuses an SSO account that has no way to re-authenticate', async () => {
    const res = await call(SSO, 'POST', '', { confirmEmail: email(SSO) });
    expect(res.status).toBe(409);
    expect(await errorCodes(res)).toEqual(['REAUTH_UNAVAILABLE']);
    expect((await statusOf(SSO))!.status).toBe('active');
  });

  it('deletes the account, sweeps credentials on every site, and the account can no longer sign in', async () => {
    const env = undefined;
    const r1 = await issueRefreshToken(db, { siteId: SITE, userId: MEMBER, audience: 'studio' }, env);
    await issueRefreshToken(db, { siteId: OTHER, userId: MEMBER, audience: 'studio' }, env);
    await db.insert(userPasskeys).values({
      userId: MEMBER, credentialId: 'cred-1049-b', publicKey: 'pk', name: 'Key', rpId: 'localhost',
    });
    await db.insert(userMetadata).values({ siteId: SITE, userId: MEMBER, privateMetadata: { note: 'x' } });
    await db.insert(userTotpRecoveryCodes).values([
      { userId: MEMBER, codeHash: await hashPassword(normalizeRecoveryCode(RECOVERY)) },
      { userId: MEMBER, codeHash: await hashPassword(normalizeRecoveryCode('ZZZZ-YYYY-XXXX')) },
    ]);
    const [key] = await db.insert(apiKeys).values({
      siteId: SITE, name: 'member key', prefix: 'lb_1049', tokenHash: 'hash-1049', createdBy: MEMBER,
    }).returning({ id: apiKeys.id });

    const res = await call(MEMBER, 'POST', '', {
      confirmEmail: `  ${email(MEMBER).toUpperCase()} `,
      password,
      recoveryCode: RECOVERY,
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ data: { status: 'deleted' } });
    expect(res.headers.get('set-cookie')).toContain('lumibase_refresh=');

    expect(await statusOf(MEMBER)).toEqual({ status: 'deleted', tokenVersion: 1 });
    const tokens = await db.select({ siteId: refreshTokens.siteId, revokedAt: refreshTokens.revokedAt })
      .from(refreshTokens).where(eq(refreshTokens.userId, MEMBER));
    expect(tokens.map((t) => t.siteId).sort()).toEqual([SITE, OTHER].sort());
    expect(tokens.every((t) => t.revokedAt !== null)).toBe(true);
    expect(await db.select().from(userPasskeys).where(eq(userPasskeys.userId, MEMBER))).toEqual([]);
    expect(await db.select().from(userTotpRecoveryCodes).where(eq(userTotpRecoveryCodes.userId, MEMBER))).toEqual([]);
    expect(await db.select().from(userMetadata).where(eq(userMetadata.userId, MEMBER))).toEqual([]);
    const [revoked] = await db.select({ revokedAt: apiKeys.revokedAt, revokedBy: apiKeys.revokedBy })
      .from(apiKeys).where(eq(apiKeys.id, key!.id));
    expect(revoked!.revokedAt).not.toBeNull();
    expect(revoked!.revokedBy).toBe(MEMBER);

    // Any access token for the account is dead (status + tokenVersion).
    expect((await call(MEMBER, 'GET')).status).toBe(401);

    // The refresh token minted before deletion cannot renew a session.
    const refresh = await app.request('/api/v1/auth/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Lumi-Site': SITE },
      body: JSON.stringify({ refreshToken: r1.token }),
    }, { JWT_SECRET: secret } as AppEnv['Bindings']);
    expect(refresh.status).toBe(401);

    // And the password no longer signs in.
    const login = await app.request('/api/v1/auth/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'X-Lumi-Site': SITE },
      body: JSON.stringify({ email: email(MEMBER), password }),
    }, { JWT_SECRET: secret } as AppEnv['Bindings']);
    expect(login.status).toBe(403);
    expect(await errorCodes(login)).toEqual(['ACCOUNT_DISABLED']);
  });

  it('keeps a deleted account deleted: SCIM, admin status edits and invites cannot revive it', async () => {
    await db.update(users).set({ status: 'deleted' }).where(eq(users.id, SSO));
    const scimToken = 'scim-token-1049';
    await db.insert(scimTokens).values({
      siteId: SITE, tokenHash: createHash('sha256').update(scimToken).digest('hex'), label: '1049',
    });
    const scim = (method: string, body: unknown) => app.request(`/scim/v2/Users/${SSO}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${scimToken}`, 'X-Lumi-Site': SITE },
      body: JSON.stringify(body),
    }, { JWT_SECRET: secret } as AppEnv['Bindings']);

    const patched = await scim('PATCH', { Operations: [{ op: 'replace', path: 'active', value: true }] });
    expect(patched.status).toBe(200);
    expect(((await patched.json()) as { active: boolean }).active).toBe(false);
    const put = await scim('PUT', { userName: email(SSO), active: true });
    expect(((await put.json()) as { active: boolean }).active).toBe(false);
    expect((await statusOf(SSO))!.status).toBe('deleted');

    const adminEdit = await app.request(`/api/v1/users/${SSO}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'X-Lumi-Site': SITE, authorization: `Bearer ${await tokenFor(ADMIN)}` },
      body: JSON.stringify({ status: 'active' }),
    }, { JWT_SECRET: secret } as AppEnv['Bindings']);
    expect(adminEdit.status).toBe(409);
    expect(await errorCodes(adminEdit)).toEqual(['ACCOUNT_DELETED']);
    expect((await statusOf(SSO))!.status).toBe('deleted');

    // Nor can an admin skip the credential sweep by setting the status directly.
    const setDeleted = await app.request(`/api/v1/users/${MEMBER}`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json', 'X-Lumi-Site': SITE, authorization: `Bearer ${await tokenFor(ADMIN)}` },
      body: JSON.stringify({ status: 'deleted' }),
    }, { JWT_SECRET: secret } as AppEnv['Bindings']);
    expect(setDeleted.status).toBe(400);
    expect((await statusOf(MEMBER))!.status).toBe('active');

    expect(await isInviteBindable(db, SSO)).toBe(false);
  });
});
