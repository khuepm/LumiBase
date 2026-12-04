import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import postgres from 'postgres';
import { PostgresDatabaseProvider } from '@lumibase/runtime/docker';
import type { AppEnv } from '../env';
import { appErrorHandler } from '../lib/app-error-handler';
import { withDb } from '../middleware/db';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';
import { sharePublicRouter } from '../routes/shares';
import { hashShareToken, siteBoundShareToken } from '../services/share-service';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * Database resolver seam (#1110, B246) — public share links against two REAL
 * Postgres databases with the full schema, through the real route, `withDb`
 * and `ShareService`.
 *
 *  - The integration database is the DEFAULT database (site registry for
 *    site-a, site-c, site-d). A throwaway database A, migrated with the
 *    repository's migrations, holds site-a. The stub resolver routes a → A,
 *    c → default, and throws for d.
 *  - The share of site-a lives on A under a site-bound token. The default
 *    database holds a REVOKED copy of that row (a stale copy left by a move),
 *    so a read that wrongly ran there answers SHARE_REVOKED, not FORBIDDEN.
 *
 * No permission rows are seeded: a share that is found and active stops at the
 * role check (403 FORBIDDEN), which is the marker that the right row was read.
 *
 * Skips without DATABASE_URL. Needs a role allowed to CREATE DATABASE, and
 * `pnpm` to run the migrations; drops everything it created in `afterAll`.
 */

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

const PROD = { LUMIBASE_ENV: 'production', LUMIBASE_RUNTIME: 'docker' } as AppEnv['Bindings'];

describe.skipIf(!hasDbIntegrationUrl)('database resolver seam — public share links per database (real Postgres)', () => {
  const suffix = randomBytes(4).toString('hex');
  const dbNameA = `lumi_share_a_${suffix}`;
  const orgId = `org_share_${suffix}`;
  const sites = ['a', 'c', 'd'].map((s) => `site-${s}-${suffix}`);
  const [siteA, siteC, siteD] = sites as [string, string, string];
  const roleId = `role_share_${suffix}`;

  const tokenA = siteBoundShareToken(siteA);
  const tokenD = siteBoundShareToken(siteD);
  const plainC = randomBytes(32).toString('hex');
  const plainStaleA = randomBytes(32).toString('hex');

  let admin: postgres.Sql;
  let adminA: postgres.Sql;
  let providerDefault: PostgresDatabaseProvider;
  let providerA: PostgresDatabaseProvider;
  let created = false;

  async function seedSites(conn: postgres.Sql, ids: string[]): Promise<void> {
    await conn`INSERT INTO lumibase_organizations (id, slug, name) VALUES (${orgId}, ${orgId}, 'share test') ON CONFLICT DO NOTHING`;
    for (const id of ids) {
      await conn`INSERT INTO lumibase_sites (id, organization_id, name) VALUES (${id}, ${orgId}, ${id}) ON CONFLICT DO NOTHING`;
    }
  }

  /** A share row. FK triggers off for the seed only: no role or item rows needed. */
  async function seedShare(conn: postgres.Sql, siteId: string, id: string, token: string, revoked = false): Promise<void> {
    const tokenHash = await hashShareToken(token);
    await conn.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO lumibase_shares (id, site_id, collection, item_id, role_id, token_hash, revoked_at)
        VALUES (${id}, ${siteId}, 'posts', 'item_1', ${roleId}, ${tokenHash}, ${revoked ? new Date() : null})`;
    });
  }

  function app() {
    const hono = new Hono<AppEnv>();
    hono.use('*', async (c, next) => {
      c.set('runtime', { database: providerDefault, cache: undefined } as unknown as AppEnv['Variables']['runtime']);
      await next();
    });
    hono.use('/api/v1/shares/*', withDb());
    hono.route('/api/v1/shares', sharePublicRouter);
    hono.onError(appErrorHandler);
    return hono;
  }

  async function read(token: string): Promise<{ status: number; code: string | undefined }> {
    const res = await app().request(`/api/v1/shares/${token}`, {}, PROD);
    const body = (await res.json()) as { errors?: Array<{ code: string }> };
    return { status: res.status, code: body.errors?.[0]?.code };
  }

  beforeAll(async () => {
    // Fails (not skips) when DATABASE_URL is set but unreachable (#427).
    await connectDbIntegration('database-routing-shares');
    const url = dbIntegrationUrl!;
    admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbNameA}`);
    created = true;
    execFileSync('pnpm', ['exec', 'tsx', 'scripts/migrate.ts'], {
      cwd: resolve(__dirname, '../../../../packages/database'),
      env: { ...process.env, DATABASE_URL: withDatabase(url, dbNameA) },
      stdio: 'ignore',
      timeout: 240_000,
    });
    adminA = postgres(withDatabase(url, dbNameA), { max: 1, onnotice: () => {} });

    await seedSites(admin, sites);
    await seedSites(adminA, [siteA]);

    await seedShare(adminA, siteA, `sh_a_${suffix}`, tokenA);
    await seedShare(admin, siteA, `sh_copy_a_${suffix}`, tokenA, true);
    await seedShare(admin, siteA, `sh_stale_a_${suffix}`, plainStaleA);
    await seedShare(admin, siteC, `sh_c_${suffix}`, plainC);

    providerDefault = new PostgresDatabaseProvider(url, url);
    providerA = new PostgresDatabaseProvider(withDatabase(url, dbNameA), withDatabase(url, dbNameA));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  }, 600_000);

  afterAll(async () => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
    await Promise.allSettled([providerDefault?.close(), providerA?.close(), adminA?.end()]);
    if (admin) {
      await admin`DELETE FROM lumibase_shares WHERE site_id IN ${admin(sites)}`.catch(() => undefined);
      await admin`DELETE FROM lumibase_sites WHERE id IN ${admin(sites)}`.catch(() => undefined);
      await admin`DELETE FROM lumibase_organizations WHERE id = ${orgId}`.catch(() => undefined);
      if (created) await admin.unsafe(`DROP DATABASE IF EXISTS ${dbNameA} WITH (FORCE)`).catch(() => undefined);
      await admin.end();
    }
  }, 120_000);

  describe('with a resolver', () => {
    beforeAll(() => {
      resetPlatformSeamsForTests();
      registerPlatformSeams({
        database: {
          resolve: (_ctx, tenant) => {
            if (tenant.siteId === siteA) return providerA;
            if (tenant.siteId === siteD) throw new Error('postgres://u:secret@db-d/none is down');
            return 'default';
          },
        },
      });
    });

    it('a site-bound token of a routed site is read on that site database, not the stale copy', async () => {
      expect(await read(tokenA)).toEqual({ status: 403, code: 'FORBIDDEN' });
    });

    it('a plain token of a default site is read on the default database', async () => {
      expect(await read(plainC)).toEqual({ status: 403, code: 'FORBIDDEN' });
    });

    it('a plain token whose row is a stale copy of a routed site is not found', async () => {
      expect(await read(plainStaleA)).toEqual({ status: 404, code: 'NOT_FOUND' });
    });

    it('a site-bound token of an unresolvable site is 503', async () => {
      expect(await read(tokenD)).toEqual({ status: 503, code: 'DATABASE_UNAVAILABLE' });
    });
  });

  describe('without a resolver', () => {
    beforeAll(() => resetPlatformSeamsForTests());

    it('every token is looked up on the default database, as before', async () => {
      expect(await read(plainC)).toEqual({ status: 403, code: 'FORBIDDEN' });
      expect(await read(plainStaleA)).toEqual({ status: 403, code: 'FORBIDDEN' });
      // The only row of this token on the default database is the revoked copy.
      expect(await read(tokenA)).toEqual({ status: 403, code: 'SHARE_REVOKED' });
    });
  });
});
