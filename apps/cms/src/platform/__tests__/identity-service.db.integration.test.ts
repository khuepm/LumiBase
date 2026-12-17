import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { eq, inArray, like, sql } from 'drizzle-orm';
import {
  files,
  identityPools,
  refreshTokens,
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
vi.mock('../../services/auth/password-policy', () => ({ checkNewPassword: async () => null }));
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
    await db.delete(roles).where(inArray(roles.siteId, ALL_SITES));
    await db.delete(sites).where(inArray(sites.id, ALL_SITES));
    await db.delete(identityPools).where(like(identityPools.name, 'IDSV%'));
  }

  async function as<T>(siteId: string, fn: (s: IdentityService) => Promise<T>): Promise<T> {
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
    await app.request('/', {}, { JWT_SECRET: 'x'.repeat(32) });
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
    expect(await as(SITE_A, (s) => s.users.enable(id))).toMatchObject({ ok: true, data: { status: 'active' } });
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
});
