import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray, like, sql } from 'drizzle-orm';
import {
  files,
  identityPools,
  policies,
  refreshTokens,
  rolePolicies,
  roles,
  sites,
  userMetadata,
  userSites,
  users,
  type Database,
} from '@lumibase/database';
import type { IdentityService } from '@lumibase/contracts/platform';
import type { AppEnv } from '../../env';
import { connectDbIntegration, hasDbIntegrationUrl } from '../../__tests__/helpers/db-harness';

/**
 * Identity service (#1241) against real Postgres: the facade's own statements
 * (pool assignment under the migration-0080 triggers, provisioning with the
 * membership in one transaction, the email lookup, the session-generation
 * bump, soft and hard deletion with real foreign keys) and the site scope.
 *
 * Every row is tagged `idsv` (sites, pools, the `idsv.test` domain), so cleanup
 * never touches another suite's data.
 */

vi.mock('../request', () => ({ authorizeEntitlement: async () => ({ allowed: true }) }));
vi.mock('../../modules/audit/logger', () => ({
  AuditLogger: class {
    write() {
      return Promise.resolve();
    }
  },
}));
vi.mock('../../services/auth/auth-events', () => ({ emitAuthEvent: () => {} }));
vi.mock('../../services/auth/password-policy', () => ({ checkNewPassword: async () => null, checkMigratedPassword: async () => null }));
vi.mock('../../modules/account-filter/service', () => ({ noteRequestMembers: async () => undefined }));
vi.mock('../../services/auth/user-metadata', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../services/auth/user-metadata')>();
  return {
    ...actual,
    // A metadata write that fails after the account insert (`{ boom: true }`).
    writeUserMetadata: async (...args: Parameters<typeof actual.writeUserMetadata>) => {
      if ((args[3].privateMetadata as Record<string, unknown> | undefined)?.boom) throw new Error('metadata write failed');
      return actual.writeUserMetadata(...args);
    },
  };
});

const { identityService } = await import('../identity');
const { passwordNeedsRehash, targetPasswordPolicy, verifyPassword } = await import('../../services/auth/password');
const { isResetTokenStale, signPasswordResetToken, verifyPasswordResetToken } = await import('../../services/auth/password-reset');

const DOMAIN = 'idsv.test';
const SITE_A = 'site_idsv_a';
const SITE_B = 'site_idsv_b';
const SITE_PLAIN = 'site_idsv_plain';
const ALL_SITES = [SITE_A, SITE_B, SITE_PLAIN];

describe.skipIf(!hasDbIntegrationUrl)('Identity service — DB integration', () => {
  let db: Database;

  async function cleanup(): Promise<void> {
    await db.delete(files).where(inArray(files.siteId, ALL_SITES));
    await db.delete(userSites).where(inArray(userSites.siteId, ALL_SITES));
    await db.delete(userMetadata).where(inArray(userMetadata.siteId, ALL_SITES));
    await db.execute(sql`DELETE FROM lumibase_users WHERE lower(email) LIKE ${`%@${DOMAIN}`}`);
    await db.delete(policies).where(inArray(policies.siteId, ALL_SITES));
    await db.delete(roles).where(inArray(roles.siteId, ALL_SITES));
    await db.delete(sites).where(inArray(sites.id, ALL_SITES));
    await db.delete(identityPools).where(like(identityPools.name, 'IDSV%'));
  }

  async function as<T>(siteId: string, fn: (s: IdentityService) => Promise<T>, env: Record<string, unknown> = {}): Promise<T> {
    let out = { error: new Error('route did not run') } as { value: T } | { error: unknown };
    const app = new Hono<AppEnv>();
    app.get('/', async (c) => {
      c.set('db', db);
      c.set('systemDb', db);
      c.set('siteId', siteId);
      c.set('requestId', 'req-idsv');
      try {
        out = { value: await fn(identityService(c, { actorEmail: `operator@${DOMAIN}` })) };
      } catch (error) {
        out = { error };
      }
      return c.json({});
    });
    await app.request('/', {}, { JWT_SECRET: 'x'.repeat(32), ...env });
    if ('error' in out) throw out.error;
    return out.value;
  }

  async function poolOf(siteId: string): Promise<string> {
    const res = await as(siteId, (s) => s.pools.create({ name: `IDSV ${siteId}` }));
    if (!res.ok) throw new Error(`pool create failed: ${res.error.code}`);
    return res.data.id;
  }

  beforeAll(async () => {
    db = await connectDbIntegration('identity-service');
    await cleanup();
  });

  afterAll(async () => {
    if (db) await cleanup();
  });

  beforeEach(async () => {
    await cleanup();
    const org = sql`(SELECT id FROM lumibase_organizations WHERE slug = 'default')`;
    await db.insert(sites).values([
      { organizationId: org, id: SITE_A, name: 'IDSV A' },
      { organizationId: org, id: SITE_B, name: 'IDSV B' },
      { organizationId: org, id: SITE_PLAIN, name: 'IDSV plain' },
    ]);
  });

  it('creates and assigns a pool; refuses a site with default-pool end users; detaches an empty pool', async () => {
    const pool = await poolOf(SITE_A);
    const [site] = await db.select({ pool: sites.endUserPoolId }).from(sites).where(eq(sites.id, SITE_A));
    expect(site!.pool).toBe(pool);
    expect(await as(SITE_A, (s) => s.pools.create({ name: 'IDSV again' }))).toMatchObject({ ok: false, error: { code: 'SITE_HAS_POOL' } });

    const [legacy] = await db.insert(users).values({ email: `legacy@${DOMAIN}`, status: 'active' }).returning({ id: users.id });
    await db.insert(userSites).values({ userId: legacy!.id, siteId: SITE_PLAIN });
    expect(await as(SITE_PLAIN, (s) => s.pools.create({ name: 'IDSV plain pool' }))).toMatchObject({
      ok: false,
      error: { code: 'SITE_HAS_END_USERS', details: { members: 1 } },
    });

    expect(await as(SITE_A, (s) => s.pools.update(pool, { policy: { session: { accessTtlSeconds: 900 } } }))).toMatchObject({
      ok: true,
      data: { policy: { session: { accessTtlSeconds: 900 } } },
    });
    expect(await as(SITE_A, (s) => s.pools.detach(pool))).toEqual({ ok: true, data: { siteId: SITE_A, poolId: null } });
    expect(await as(SITE_A, (s) => s.pools.list())).toEqual([]);
  });

  it('provisions an end user with its membership and metadata; the lookup is per pool', async () => {
    const pool = await poolOf(SITE_A);
    const res = await as(SITE_A, (s) =>
      s.users.provision({ email: `Mai@${DOMAIN}`, password: 'Correct-Horse-Battery-55', privateMetadata: { tier: 2 } }),
    );
    expect(res).toMatchObject({ ok: true, data: { poolId: pool, status: 'active', hasPassword: true } });
    if (!res.ok) throw new Error('provision failed');
    const [member] = await db.select().from(userSites).where(eq(userSites.userId, res.data.id));
    expect(member).toMatchObject({ siteId: SITE_A });
    expect(res.data.roleId).toBe(member!.roleId);
    const [meta] = await db.select().from(userMetadata).where(eq(userMetadata.userId, res.data.id));
    expect(meta!.privateMetadata).toEqual({ tier: 2 });

    expect((await as(SITE_A, (s) => s.users.findByEmail(`mai@${DOMAIN}`)))?.id).toBe(res.data.id);
    expect(await as(SITE_A, (s) => s.users.provision({ email: `mai@${DOMAIN}` }))).toMatchObject({ ok: false, error: { code: 'EMAIL_TAKEN' } });
  });

  it('provision is all or nothing: a failed metadata write leaves no account and no membership', async () => {
    await poolOf(SITE_A);
    await expect(as(SITE_A, (s) => s.users.provision({ email: `half@${DOMAIN}`, privateMetadata: { boom: true } }))).rejects.toThrow(
      /metadata write failed/,
    );
    expect(await db.select().from(users).where(eq(users.email, `half@${DOMAIN}`))).toEqual([]);
    expect(await db.select().from(userSites).where(eq(userSites.siteId, SITE_A))).toEqual([]);
    // So a retry is not refused with EMAIL_TAKEN.
    expect(await as(SITE_A, (s) => s.users.provision({ email: `half@${DOMAIN}`, privateMetadata: { ok: 1 } }))).toMatchObject({ ok: true });
  });

  it('site B cannot read or change site A pool or end user', async () => {
    const poolA = await poolOf(SITE_A);
    await poolOf(SITE_B);
    const res = await as(SITE_A, (s) => s.users.provision({ email: `a@${DOMAIN}` }));
    if (!res.ok) throw new Error('provision failed');
    const id = res.data.id;

    expect(await as(SITE_B, (s) => s.pools.get(poolA))).toBeNull();
    expect(await as(SITE_B, (s) => s.pools.detach(poolA))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    expect(await as(SITE_B, (s) => s.users.get(id))).toBeNull();
    expect(await as(SITE_B, (s) => s.users.findByEmail(`a@${DOMAIN}`))).toBeNull();
    for (const op of ['disable', 'revokeSessions', 'delete', 'hardDelete'] as const) {
      expect(await as<unknown>(SITE_B, (s) => s.users[op](id))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
    }
    const [row] = await db.select({ status: users.status, tokenVersion: users.tokenVersion }).from(users).where(eq(users.id, id));
    expect(row).toEqual({ status: 'active', tokenVersion: 0 });
  });

  it('a pool shared with site B: site A cannot change a member of both, nor the pool', async () => {
    const pool = await poolOf(SITE_A);
    await db.update(sites).set({ endUserPoolId: pool }).where(eq(sites.id, SITE_B));
    const res = await as(SITE_A, (s) => s.users.provision({ email: `both@${DOMAIN}` }));
    if (!res.ok) throw new Error('provision failed');
    const id = res.data.id;
    await db.insert(userSites).values({ userId: id, siteId: SITE_B });

    for (const op of ['disable', 'revokeSessions', 'delete', 'hardDelete'] as const) {
      expect(await as<unknown>(SITE_A, (s) => s.users[op](id))).toMatchObject({ ok: false, error: { code: 'SHARED_WITH_OTHER_SITES' } });
    }
    expect(await as(SITE_A, (s) => s.pools.update(pool, { name: 'IDSV renamed' }))).toMatchObject({
      ok: false,
      error: { code: 'SHARED_WITH_OTHER_SITES' },
    });
    const [row] = await db.select({ status: users.status, tokenVersion: users.tokenVersion }).from(users).where(eq(users.id, id));
    expect(row).toEqual({ status: 'active', tokenVersion: 0 });
    expect(await db.select().from(userSites).where(eq(userSites.userId, id))).toHaveLength(2);

    // Once site B no longer has it, site A manages it again.
    await db.delete(userSites).where(eq(userSites.siteId, SITE_B));
    await db.update(sites).set({ endUserPoolId: null }).where(eq(sites.id, SITE_B));
    expect(await as(SITE_A, (s) => s.users.disable(id))).toMatchObject({ ok: true, data: { status: 'suspended' } });
    expect(await as(SITE_A, (s) => s.pools.update(pool, { name: 'IDSV renamed' }))).toMatchObject({ ok: true });
  });

  it('disable bumps the generation and revokes refresh tokens; enable restores', async () => {
    await poolOf(SITE_A);
    const res = await as(SITE_A, (s) => s.users.provision({ email: `s@${DOMAIN}` }));
    if (!res.ok) throw new Error('provision failed');
    const id = res.data.id;
    await db.insert(refreshTokens).values({
      userId: id,
      siteId: SITE_A,
      tokenHash: `idsv-${id}`,
      familyId: `fam-${id}`,
      audience: 'frontend',
      expiresAt: new Date(Date.now() + 60_000),
    });

    expect(await as(SITE_A, (s) => s.users.disable(id))).toMatchObject({ ok: true, data: { status: 'suspended' } });
    const [row] = await db.select({ tokenVersion: users.tokenVersion }).from(users).where(eq(users.id, id));
    expect(row!.tokenVersion).toBe(1);
    const tokens = await db.select({ revokedAt: refreshTokens.revokedAt }).from(refreshTokens).where(eq(refreshTokens.userId, id));
    expect(tokens.every((t) => t.revokedAt !== null)).toBe(true);
    expect(await as(SITE_A, (s) => s.users.enable(id, { source: 'admin' }))).toMatchObject({ ok: true, data: { status: 'active' } });
  });

  it('delete is the soft deletion; hardDelete removes the row, or refuses atomically while something references it', async () => {
    await poolOf(SITE_A);
    const soft = await as(SITE_A, (s) => s.users.provision({ email: `soft@${DOMAIN}` }));
    if (!soft.ok) throw new Error('provision failed');
    expect(await as(SITE_A, (s) => s.users.delete(soft.data.id))).toMatchObject({ ok: true });
    const [softRow] = await db.select({ status: users.status }).from(users).where(eq(users.id, soft.data.id));
    expect(softRow!.status).toBe('deleted');
    expect(await as(SITE_A, (s) => s.users.hardDelete(soft.data.id))).toMatchObject({ ok: true, data: { removed: true } });
    expect(await db.select().from(users).where(eq(users.id, soft.data.id))).toEqual([]);
    expect(await db.select().from(userSites).where(eq(userSites.userId, soft.data.id))).toEqual([]);

    const author = await as(SITE_A, (s) => s.users.provision({ email: `author@${DOMAIN}` }));
    if (!author.ok) throw new Error('provision failed');
    await db.insert(files).values({
      siteId: SITE_A,
      filenameDisk: 'idsv.bin',
      filenameDownload: 'idsv.bin',
      mime: 'application/octet-stream',
      filesize: 1,
      uploadedBy: author.data.id,
    });
    expect(await as(SITE_A, (s) => s.users.hardDelete(author.data.id))).toMatchObject({
      ok: false,
      error: { code: 'ACCOUNT_REFERENCED', status: 409 },
    });
    // Rolled back as a whole: not even the soft deletion happened.
    const [kept] = await db.select({ status: users.status }).from(users).where(eq(users.id, author.data.id));
    expect(kept!.status).toBe('active');
  });
  // ── #1250 item 16: hash migration ─────────────────────────────────────────

  /** A passwordless end user of `siteId` (provisioned without a password). */
  async function passwordless(siteId: string, local: string): Promise<string> {
    const res = await as(siteId, (s) => s.users.provision({ email: `${local}@${DOMAIN}` }));
    if (!res.ok) throw new Error(`provision failed: ${res.error.code}`);
    return res.data.id;
  }

  // The service only reads bindings (no socket, no CF binding): the same
  // statements run under Workers-shaped and Node-shaped (Docker) bindings.
  const RUNTIMES: Array<[string, Record<string, unknown>]> = [
    ['Workers bindings', {}],
    ['Docker bindings', { incoming: { socket: { remoteAddress: '127.0.0.1' } } }],
  ];

  for (const [runtime, env] of RUNTIMES) {
    it(`setInitialPassword sets a usable hash at the target policy and voids earlier reset links (${runtime})`, async () => {
      const pool = await poolOf(SITE_A);
      const id = await passwordless(SITE_A, `mig-${runtime.split(' ')[0]!.toLowerCase()}`);
      const resetBefore = await signPasswordResetToken({ userId: id, siteId: SITE_A, poolId: pool }, 'x'.repeat(32));
      await new Promise((r) => setTimeout(r, 5));
      const [before] = await db.select({ tokenVersion: users.tokenVersion }).from(users).where(eq(users.id, id));

      const res = await as(SITE_A, (s) => s.users.setInitialPassword(id, { password: 'from-the-old-provider', origin: 'migration' }), env);
      expect(res).toEqual({ ok: true, data: { userId: id, set: true } });

      const [row] = await db.select().from(users).where(eq(users.id, id));
      expect(row!.passwordHash).not.toContain('from-the-old-provider');
      expect(await verifyPassword('from-the-old-provider', row!.passwordHash!)).toBe(true);
      expect(passwordNeedsRehash(row!.passwordHash!, targetPasswordPolicy(env))).toBe(false);
      expect(row!.tokenVersion).toBe(before!.tokenVersion);
      const claims = await verifyPasswordResetToken(resetBefore, 'x'.repeat(32));
      expect(claims).not.toBeNull();
      expect(isResetTokenStale(claims!.issuedAt, row!.passwordChangedAt)).toBe(true);
      expect(await as(SITE_A, (s) => s.users.get(id))).toMatchObject({ hasPassword: true });
    });
  }

  it('setInitialPassword: two concurrent calls set exactly one password', async () => {
    await poolOf(SITE_A);
    const id = await passwordless(SITE_A, 'race');
    const results = await Promise.all(
      ['first-password', 'second-password', 'third-password'].map((password) =>
        as(SITE_A, (s) => s.users.setInitialPassword(id, { password, origin: 'migration' })),
      ),
    );
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.filter((r) => !r.ok).map((r) => (r.ok ? null : r.error.code))).toEqual(['PASSWORD_ALREADY_SET', 'PASSWORD_ALREADY_SET']);
    const [row] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, id));
    const matches = await Promise.all(['first-password', 'second-password', 'third-password'].map((p) => verifyPassword(p, row!.hash!)));
    expect(matches.filter(Boolean)).toHaveLength(1);
  });

  it('setInitialPassword: set then nulled is PASSWORD_ALREADY_SET; another pool is NOT_FOUND; suspended is INVALID_STATE', async () => {
    await poolOf(SITE_A);
    await poolOf(SITE_B);
    const id = await passwordless(SITE_A, 'nulled');
    expect((await as(SITE_A, (s) => s.users.setInitialPassword(id, { password: 'p1', origin: 'migration' }))).ok).toBe(true);
    await db.update(users).set({ passwordHash: null }).where(eq(users.id, id));
    expect(await as(SITE_A, (s) => s.users.setInitialPassword(id, { password: 'p2', origin: 'migration' }))).toMatchObject({
      ok: false,
      error: { code: 'PASSWORD_ALREADY_SET', status: 409 },
    });
    const [kept] = await db.select({ hash: users.passwordHash }).from(users).where(eq(users.id, id));
    expect(kept!.hash).toBeNull();

    const other = await passwordless(SITE_B, 'otherpool');
    expect(await as(SITE_A, (s) => s.users.setInitialPassword(other, { password: 'p', origin: 'migration' }))).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });

    const suspended = await passwordless(SITE_A, 'suspended');
    expect((await as(SITE_A, (s) => s.users.disable(suspended))).ok).toBe(true);
    expect(await as(SITE_A, (s) => s.users.setInitialPassword(suspended, { password: 'p', origin: 'migration' }))).toMatchObject({
      ok: false,
      error: { code: 'INVALID_STATE' },
    });
    const locked = await passwordless(SITE_A, 'locked');
    await db.update(users).set({ lockedUntil: new Date(Date.now() + 60_000) }).where(eq(users.id, locked));
    expect(await as(SITE_A, (s) => s.users.setInitialPassword(locked, { password: 'p', origin: 'migration' }))).toMatchObject({
      ok: false,
      error: { code: 'INVALID_STATE' },
    });
  });

  it('provision is idempotent on externalId, also when two calls race', async () => {
    await poolOf(SITE_A);
    const input = { email: `ext@${DOMAIN}`, externalId: 'idp|idsv-1' };
    const results = await Promise.all([1, 2, 3].map(() => as(SITE_A, (s) => s.users.provision(input))));
    expect(results.map((r) => (r.ok ? "ok" : r.error.code + ":" + r.error.message))).toEqual(["ok", "ok", "ok"]);
    const ids = new Set(results.map((r) => (r.ok ? r.data.id : null)));
    expect(ids.size).toBe(1);
    const rows = await db.select({ id: users.id, externalId: users.externalId }).from(users).where(eq(users.externalId, 'idp|idsv-1'));
    expect(rows).toHaveLength(1);
    expect(await as(SITE_A, (s) => s.users.provision({ email: `ext2@${DOMAIN}`, externalId: 'idp|idsv-1' }))).toMatchObject({
      ok: false,
      error: { code: 'EXTERNAL_ID_TAKEN' },
    });
  });

  // ─── #1250 items 22, 23, 4 ──────────────────────────────────────────────────

  it('suspension source: recorded, lifted only by its source, re-asserted in the write', async () => {
    await poolOf(SITE_A);
    const made = await as(SITE_A, (s) => s.users.provision({ email: `src@${DOMAIN}` }));
    if (!made.ok) throw new Error('provision failed');
    const id = made.data.id;
    const row = async () => (await db.select({ status: users.status, suspendedBy: users.suspendedBy }).from(users).where(eq(users.id, id)))[0];

    expect(await as(SITE_A, (s) => s.users.disable(id, { source: 'directory_sync' }))).toMatchObject({ ok: true, data: { suspendedBy: 'directory_sync' } });
    expect(await row()).toEqual({ status: 'suspended', suspendedBy: 'directory_sync' });
    expect(await as(SITE_A, (s) => s.users.enable(id, { source: 'admin' }))).toMatchObject({ ok: false, error: { code: 'SUSPENSION_SOURCE_MISMATCH' } });
    expect(await as(SITE_A, (s) => s.users.enable(id, { source: 'directory_sync' }))).toMatchObject({ ok: true, data: { status: 'active', suspendedBy: null } });
    expect(await row()).toEqual({ status: 'active', suspendedBy: null });

    // The CHECK constraint refuses a source outside the list (on a suspended
    // row: on any other the reset trigger keeps the column NULL).
    await expect(db.execute(sql`UPDATE lumibase_users SET status = 'suspended', suspended_by = 'someone' WHERE id = ${id}`)).rejects.toThrow();
    // A writer that lifts without naming the column leaves no stale source.
    await db.execute(sql`UPDATE lumibase_users SET status = 'suspended', suspended_by = 'anomaly' WHERE id = ${id}`);
    await db.execute(sql`UPDATE lumibase_users SET status = 'active' WHERE id = ${id}`);
    expect(await row()).toEqual({ status: 'active', suspendedBy: null });
  });

  it('changeRole: moves only this site\'s membership and ends access tokens', async () => {
    const pool = await poolOf(SITE_A);
    const [member] = await db.insert(roles).values({ siteId: SITE_A, name: 'IDSV member', appAccess: false }).returning({ id: roles.id });
    const [editor] = await db.insert(roles).values({ siteId: SITE_A, name: 'IDSV editor', appAccess: true }).returning({ id: roles.id });
    const made = await as(SITE_A, (s) => s.users.provision({ email: `role@${DOMAIN}` }));
    if (!made.ok) throw new Error('provision failed');
    const before = (await db.select({ v: users.tokenVersion }).from(users).where(eq(users.id, made.data.id)))[0]!.v;

    expect(await as(SITE_A, (s) => s.users.changeRole(made.data.id, editor!.id))).toMatchObject({ ok: false, error: { code: 'ROLE_NOT_ALLOWED' } });
    expect(await as(SITE_A, (s) => s.users.changeRole(made.data.id, member!.id))).toMatchObject({ ok: true, data: { roleId: member!.id, poolId: pool } });
    const [membership] = await db.select({ roleId: userSites.roleId }).from(userSites).where(eq(userSites.userId, made.data.id));
    expect(membership!.roleId).toBe(member!.id);
    expect((await db.select({ v: users.tokenVersion }).from(users).where(eq(users.id, made.data.id)))[0]!.v).toBe(before + 1);
    // Site B cannot reach it.
    await poolOf(SITE_B);
    expect(await as(SITE_B, (s) => s.users.changeRole(made.data.id, member!.id))).toMatchObject({ ok: false, error: { code: 'NOT_FOUND' } });
  });

  it('changeRole and provision: refuse an elevated role without Studio access (admin bypass, or an elevated policy)', async () => {
    await poolOf(SITE_A);
    const made = await as(SITE_A, (s) => s.users.provision({ email: `elev@${DOMAIN}` }));
    if (!made.ok) throw new Error('provision failed');
    // `admin_access` bypasses every permission check, Studio or not.
    const [bypass] = await db.insert(roles).values({ siteId: SITE_A, name: 'IDSV bypass', appAccess: false, adminAccess: true }).returning({ id: roles.id });
    // A plain role whose attached policy grants the bypass or Studio access.
    const [viaPolicy] = await db.insert(roles).values({ siteId: SITE_A, name: 'IDSV via policy', appAccess: false }).returning({ id: roles.id });
    const [adminPolicy] = await db.insert(policies).values({ siteId: SITE_A, name: 'IDSV admin policy', adminAccess: true }).returning({ id: policies.id });
    await db.insert(rolePolicies).values({ roleId: viaPolicy!.id, policyId: adminPolicy!.id });
    const [viaAppPolicy] = await db.insert(roles).values({ siteId: SITE_A, name: 'IDSV via app policy', appAccess: false }).returning({ id: roles.id });
    const [appPolicy] = await db.insert(policies).values({ siteId: SITE_A, name: 'IDSV app policy', appAccess: true }).returning({ id: policies.id });
    await db.insert(rolePolicies).values({ roleId: viaAppPolicy!.id, policyId: appPolicy!.id });
    const before = (await db.select({ roleId: userSites.roleId }).from(userSites).where(eq(userSites.userId, made.data.id)))[0]!.roleId;

    for (const role of [bypass!, viaPolicy!, viaAppPolicy!]) {
      expect(await as(SITE_A, (s) => s.users.changeRole(made.data.id, role.id))).toMatchObject({ ok: false, error: { code: 'ROLE_NOT_ALLOWED' } });
    }
    expect((await db.select({ roleId: userSites.roleId }).from(userSites).where(eq(userSites.userId, made.data.id)))[0]!.roleId).toBe(before);
    // `provision` holds the same line.
    for (const role of [bypass!, viaPolicy!, viaAppPolicy!]) {
      expect(await as(SITE_A, (s) => s.users.provision({ email: `elev-${role.id}@${DOMAIN}`, roleId: role.id }))).toMatchObject({ ok: false, error: { code: 'ROLE_NOT_ALLOWED' } });
    }
  });

  it('email verified: read from the column, cleared by the trigger when the address changes', async () => {
    await poolOf(SITE_A);
    const made = await as(SITE_A, (s) => s.users.provision({ email: `ver@${DOMAIN}` }));
    if (!made.ok) throw new Error('provision failed');
    expect(made.data).toMatchObject({ emailVerified: false, emailVerifiedAt: null });
    const at = new Date('2026-12-01T00:00:00Z');
    await db.update(users).set({ emailVerifiedAt: at }).where(eq(users.id, made.data.id));
    expect(await as(SITE_A, (s) => s.users.get(made.data.id))).toMatchObject({ emailVerified: true, emailVerifiedAt: at });

    // Same address in another case: still proven. Another address: not.
    await db.update(users).set({ email: `VER@${DOMAIN}` }).where(eq(users.id, made.data.id));
    expect(await as(SITE_A, (s) => s.users.get(made.data.id))).toMatchObject({ emailVerified: true });
    await db.update(users).set({ email: `ver2@${DOMAIN}` }).where(eq(users.id, made.data.id));
    expect(await as(SITE_A, (s) => s.users.get(made.data.id))).toMatchObject({ emailVerified: false, emailVerifiedAt: null });
  });
});
