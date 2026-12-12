import { randomBytes } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import postgres from 'postgres';
import type { Database } from '@lumibase/database';
import { PostgresDatabaseProvider } from '@lumibase/runtime/docker';
import type { AppEnv } from '../env';
import { appErrorHandler } from '../lib/app-error-handler';
import { withDb } from '../middleware/db';
import { withLogger } from '../middleware/logger';
import { withRls } from '../middleware/rls';
import { attachSiteDatabases, jobDbFor } from '../platform/database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * Database resolver seam (#1110, B251) against two REAL Postgres databases.
 *
 * The unit suites (`db-routing.test.ts`, `database-background.test.ts`) prove
 * routing with recording fakes. This one runs the same paths on real
 * connections:
 *
 *  - two throwaway databases (`db A`, `db B`) are created next to the
 *    integration database, which stays the runtime's DEFAULT database;
 *  - each of the three holds a `route_probe` table with RLS on `site_id =
 *    app.site_id`, and a NOSUPERUSER NOBYPASSRLS role is the app role on all
 *    three, so `LUMIBASE_DB_RLS=enforce` actually filters;
 *  - a stub resolver sends `site-a` to db A and `site-b` to db B.
 *
 * Every row a request or job writes is then read back with the superuser
 * connection of each database, so the assertion is "which database got it",
 * not "what the code says it did".
 *
 * Skips without DATABASE_URL like the other `.db.integration` suites. Needs a
 * role allowed to CREATE DATABASE and CREATE ROLE (the CI superuser). The
 * databases, the probe table in the default database and the role are dropped
 * in `afterAll`.
 */

const ENFORCE = { LUMIBASE_ENV: 'production', LUMIBASE_DB_RLS: 'enforce' };
const PROD = { LUMIBASE_ENV: 'production' };

function withDatabase(url: string, database: string, user?: { name: string; password: string }): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  if (user) {
    u.username = user.name;
    u.password = user.password;
  }
  return u.toString();
}

describe.skipIf(!hasDbIntegrationUrl)('database resolver seam — two real Postgres databases', () => {
  const suffix = randomBytes(4).toString('hex');
  const dbNameA = `lumi_route_a_${suffix}`;
  const dbNameB = `lumi_route_b_${suffix}`;
  const role = { name: `lumi_route_app_${suffix}`, password: `pw_${randomBytes(8).toString('hex')}` };

  let admin: postgres.Sql;
  let adminA: postgres.Sql;
  let adminB: postgres.Sql;
  let defaultName = '';
  let providerDefault: PostgresDatabaseProvider;
  let providerA: PostgresDatabaseProvider;
  let providerB: PostgresDatabaseProvider;
  let systemDefault: Database;
  let created = false;

  async function prepareProbe(conn: postgres.Sql): Promise<void> {
    // A run that crashed before afterAll may have left the probe table behind.
    await conn.unsafe(`
      DROP TABLE IF EXISTS route_probe;
      CREATE TABLE route_probe (site_id text NOT NULL, note text NOT NULL);
      ALTER TABLE route_probe ENABLE ROW LEVEL SECURITY;
      CREATE POLICY route_probe_site ON route_probe
        USING (site_id = current_setting('app.site_id', true))
        WITH CHECK (site_id = current_setting('app.site_id', true));
      GRANT SELECT, INSERT ON route_probe TO ${role.name};
    `);
  }

  const rows = async (conn: postgres.Sql) =>
    (await conn<{ site_id: string; note: string }[]>`SELECT site_id, note FROM route_probe ORDER BY note`).map(
      (r) => `${r.site_id}:${r.note}`,
    );

  beforeAll(async () => {
    // The CI job sets LUMIBASE_ENV=development, and `resolveSql` reads
    // process.env too: in development a site on 'default' opens DATABASE_URL
    // instead of using the runtime provider this suite is about.
    vi.stubEnv('LUMIBASE_ENV', 'production');
    // Fails the suite loudly when DATABASE_URL is set but unreachable. Also the
    // default SYSTEM db for the queue path (the harness superuser).
    systemDefault = await connectDbIntegration('database-routing');
    const url = dbIntegrationUrl!;
    defaultName = decodeURIComponent(new URL(url).pathname.slice(1));
    admin = postgres(url, { max: 1, onnotice: () => {} });

    await admin.unsafe(`CREATE ROLE ${role.name} LOGIN PASSWORD '${role.password}' NOSUPERUSER NOBYPASSRLS`);
    await admin.unsafe(`CREATE DATABASE ${dbNameA}`);
    await admin.unsafe(`CREATE DATABASE ${dbNameB}`);
    created = true;
    adminA = postgres(withDatabase(url, dbNameA), { max: 1, onnotice: () => {} });
    adminB = postgres(withDatabase(url, dbNameB), { max: 1, onnotice: () => {} });
    for (const conn of [admin, adminA, adminB]) await prepareProbe(conn);
    for (const name of [dbNameA, dbNameB, defaultName]) {
      await admin.unsafe(`GRANT CONNECT ON DATABASE "${name}" TO ${role.name}`);
    }

    // App role = the NOBYPASSRLS role; system role = the harness superuser.
    providerDefault = new PostgresDatabaseProvider(withDatabase(url, defaultName, role), url);
    providerA = new PostgresDatabaseProvider(withDatabase(url, dbNameA, role), withDatabase(url, dbNameA));
    providerB = new PostgresDatabaseProvider(withDatabase(url, dbNameB, role), withDatabase(url, dbNameB));

    resetPlatformSeamsForTests();
    registerPlatformSeams({
      database: {
        resolve: (_ctx, tenant) => {
          if (tenant.siteId === 'site-a') return providerA;
          if (tenant.siteId === 'site-b') return providerB;
          if (tenant.siteId === 'site-broken') throw new Error('postgres://u:secret@db-x/none is down');
          return 'default';
        },
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  }, 60_000);

  afterAll(async () => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await Promise.allSettled([providerDefault?.close(), providerA?.close(), providerB?.close()]);
    await Promise.allSettled([adminA?.end(), adminB?.end()]);
    if (admin) {
      await admin.unsafe('DROP TABLE IF EXISTS route_probe').catch(() => undefined);
      if (created) {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${dbNameA} WITH (FORCE)`).catch(() => undefined);
        await admin.unsafe(`DROP DATABASE IF EXISTS ${dbNameB} WITH (FORCE)`).catch(() => undefined);
      }
      await admin.unsafe(`REVOKE CONNECT ON DATABASE "${defaultName}" FROM ${role.name}`).catch(() => undefined);
      await admin.unsafe(`DROP ROLE IF EXISTS ${role.name}`).catch(() => undefined);
      await admin.end();
    }
  }, 60_000);

  /** The real middleware chain, with the default provider as the runtime database. */
  function app(handler: (db: Database, siteId: string) => Promise<unknown>) {
    const a = new Hono<AppEnv>();
    a.use('*', withLogger());
    a.use('*', async (c, next) => {
      c.set('runtime', { database: providerDefault } as unknown as AppEnv['Variables']['runtime']);
      const site = c.req.header('x-lumi-site');
      if (site) c.set('siteId', site);
      await next();
    });
    a.use('*', withDb());
    a.use('*', withRls());
    a.post('*', async (c) => c.json({ data: await handler(c.get('db'), c.get('siteId')) }));
    a.onError(appErrorHandler);
    return a;
  }

  const forSite = (siteId: string) => ({ method: 'POST', headers: { 'x-lumi-site': siteId } });

  it('enforce: each site\'s writes land in its own database only, scoped by app.site_id', async () => {
    const write = app(async (db, siteId) => {
      await db.execute(sql`INSERT INTO route_probe (site_id, note) VALUES (${siteId}, 'req-enforce')`);
      const seen = await db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM route_probe`);
      return seen;
    });
    expect((await write.request('/', forSite('site-a'), ENFORCE)).status).toBe(200);
    expect((await write.request('/', forSite('site-b'), ENFORCE)).status).toBe(200);
    expect((await write.request('/', forSite('site-c'), ENFORCE)).status).toBe(200);

    expect(await rows(adminA)).toEqual(['site-a:req-enforce']);
    expect(await rows(adminB)).toEqual(['site-b:req-enforce']);
    // A site the resolver leaves on 'default' runs on the runtime database.
    expect(await rows(admin)).toEqual(['site-c:req-enforce']);
  });

  it('enforce: on its own database a site still cannot write or read another site\'s rows (NOBYPASSRLS)', async () => {
    await adminA`INSERT INTO route_probe (site_id, note) VALUES ('site-z', 'foreign-row')`;
    const probe = app(async (db) => {
      const visible = await db.execute<{ site_id: string }>(sql`SELECT site_id FROM route_probe`);
      let crossWrite = 'allowed';
      try {
        await db.execute(sql`INSERT INTO route_probe (site_id, note) VALUES ('site-b', 'cross-write')`);
      } catch {
        crossWrite = 'refused';
      }
      return { sites: [...new Set([...visible].map((r) => r.site_id))], crossWrite };
    });
    const res = await probe.request('/', forSite('site-a'), ENFORCE);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { sites: string[]; crossWrite: string } };
    expect(body.data.sites).toEqual(['site-a']);
    expect(body.data.crossWrite).toBe('refused');
    expect((await rows(adminA)).filter((r) => r.includes('cross-write'))).toEqual([]);
    expect((await rows(adminB)).filter((r) => r.includes('cross-write'))).toEqual([]);
  });

  it('flag off: routing still chooses the database (no scope, so the policy is satisfied by no one)', async () => {
    // Without enforce the app role carries no app.site_id, so RLS hides and
    // refuses everything — proof the statement really ran on db B's role, and
    // nothing reached db A or the default database.
    const attempt = app(async (db) => {
      try {
        await db.execute(sql`INSERT INTO route_probe (site_id, note) VALUES ('site-b', 'req-prod')`);
        return 'inserted';
      } catch {
        return 'refused-by-rls';
      }
    });
    const res = await attempt.request('/', forSite('site-b'), PROD);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { data: string }).data).toBe('refused-by-rls');
    for (const conn of [admin, adminA, adminB]) {
      expect((await rows(conn)).filter((r) => r.includes('req-prod'))).toEqual([]);
    }
  });

  it('a failing resolver is a 503 and no statement reaches any database', async () => {
    let ran = false;
    const touch = app(async (db) => {
      ran = true;
      await db.execute(sql`INSERT INTO route_probe (site_id, note) VALUES ('site-broken', 'must-not-exist')`);
    });
    const res = await touch.request('/', forSite('site-broken'), ENFORCE);
    expect(res.status).toBe(503);
    expect(ran).toBe(false);
    for (const conn of [admin, adminA, adminB]) {
      expect((await rows(conn)).filter((r) => r.includes('must-not-exist'))).toEqual([]);
    }
  });

  it('queue path: a job of each site runs on that site\'s database, on its system connection', async () => {
    attachSiteDatabases({ db: systemDefault, runtime: { database: providerDefault } as never, env: ENFORCE });
    for (const siteId of ['site-a', 'site-b', 'site-c']) {
      const db = await jobDbFor(systemDefault, siteId);
      // System role (superuser here): no scope needed, RLS does not apply.
      await db.execute(sql`INSERT INTO route_probe (site_id, note) VALUES (${siteId}, 'job')`);
    }
    expect(await jobDbFor(systemDefault, 'site-c')).toBe(systemDefault);
    expect((await rows(adminA)).filter((r) => r.endsWith(':job'))).toEqual(['site-a:job']);
    expect((await rows(adminB)).filter((r) => r.endsWith(':job'))).toEqual(['site-b:job']);
    expect((await rows(admin)).filter((r) => r.endsWith(':job'))).toEqual(['site-c:job']);
    await expect(jobDbFor(systemDefault, 'site-broken')).rejects.toThrow();
  });
});
