import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import postgres from 'postgres';
import type { Database } from '@lumibase/database';
import { PostgresDatabaseProvider } from '@lumibase/runtime/docker';
import { sweepStaleApprovalClaims } from '../services/approval-claim-sweeper';
import { attachSiteDatabases, forEachSiteDatabase } from '../platform/database';
import { registerPlatformSeams, resetPlatformSeamsForTests } from '../platform/registry';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from './helpers/db-harness';

/**
 * Database resolver seam (#1110, B243) — a REAL cron sweep, one pass per
 * database, against three real Postgres databases with the full schema.
 *
 *  - The integration database is the DEFAULT database and holds the site
 *    registry (`lumibase_sites`, control plane) for four sites.
 *  - Two throwaway databases, migrated with the repository's migrations, hold
 *    site-a and site-b. A stub resolver routes a → A, b → B, c → default and
 *    throws for d.
 *  - Every database holds a stale `deciding` approval claim for its own site.
 *    The default database ALSO holds stale copies for site-a and site-b (rows
 *    left behind by a move) and one for site-d.
 *
 * `sweepStaleApprovalClaims` then runs through `forEachSiteDatabase`. Each
 * row is read back with a superuser connection per database: the routed
 * sites' rows are swept on their own database, site-c on the default one, and
 * neither the stale copies nor the unresolvable site-d are touched on the
 * default database.
 *
 * Skips without DATABASE_URL. Needs a role allowed to CREATE DATABASE, and
 * `pnpm` to run the migrations; drops everything it created in `afterAll`.
 */

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

const STALE = new Date(Date.now() - 24 * 60 * 60 * 1000);

describe.skipIf(!hasDbIntegrationUrl)('database resolver seam — cron sweep per database (real Postgres)', () => {
  const suffix = randomBytes(4).toString('hex');
  const dbNameA = `lumi_sweep_a_${suffix}`;
  const dbNameB = `lumi_sweep_b_${suffix}`;
  const orgId = `org_sweep_${suffix}`;
  const sites = ['a', 'b', 'c', 'd'].map((s) => `site-${s}-${suffix}`);
  const [siteA, siteB, siteC, siteD] = sites as [string, string, string, string];

  let admin: postgres.Sql;
  let adminA: postgres.Sql;
  let adminB: postgres.Sql;
  let providerA: PostgresDatabaseProvider;
  let providerB: PostgresDatabaseProvider;
  let systemDefault: Database;
  let created = false;

  async function seedSites(conn: postgres.Sql, ids: string[]): Promise<void> {
    await conn`INSERT INTO lumibase_organizations (id, slug, name) VALUES (${orgId}, ${orgId}, 'sweep test') ON CONFLICT DO NOTHING`;
    for (const id of ids) {
      await conn`INSERT INTO lumibase_sites (id, organization_id, name) VALUES (${id}, ${orgId}, ${id}) ON CONFLICT DO NOTHING`;
    }
  }

  /** A stale `deciding` claim. FK triggers off for the seed only: no run rows needed. */
  async function seedClaim(conn: postgres.Sql, siteId: string, id: string): Promise<void> {
    await conn.begin(async (tx) => {
      await tx`SET LOCAL session_replication_role = replica`;
      await tx`
        INSERT INTO lumibase_agent_approvals (id, run_id, site_id, subject_type, subject_id, status, decided_at)
        VALUES (${id}, ${`run_${id}`}, ${siteId}, 'item', 'subject', 'deciding', ${STALE})`;
    });
  }

  const statusOf = async (conn: postgres.Sql, id: string) =>
    (await conn<{ status: string }[]>`SELECT status FROM lumibase_agent_approvals WHERE id = ${id}`)[0]?.status;

  beforeAll(async () => {
    systemDefault = await connectDbIntegration('database-routing-sweeps');
    const url = dbIntegrationUrl!;
    admin = postgres(url, { max: 1, onnotice: () => {} });
    await admin.unsafe(`CREATE DATABASE ${dbNameA}`);
    await admin.unsafe(`CREATE DATABASE ${dbNameB}`);
    created = true;
    const databaseDir = resolve(__dirname, '../../../../packages/database');
    for (const name of [dbNameA, dbNameB]) {
      execFileSync('pnpm', ['exec', 'tsx', 'scripts/migrate.ts'], {
        cwd: databaseDir,
        env: { ...process.env, DATABASE_URL: withDatabase(url, name) },
        stdio: 'ignore',
        timeout: 240_000,
      });
    }
    adminA = postgres(withDatabase(url, dbNameA), { max: 1, onnotice: () => {} });
    adminB = postgres(withDatabase(url, dbNameB), { max: 1, onnotice: () => {} });

    // Registry on the default database; each routed database carries its own
    // site's registry row (its foreign keys need it).
    await seedSites(admin, sites);
    await seedSites(adminA, [siteA]);
    await seedSites(adminB, [siteB]);

    await seedClaim(adminA, siteA, `ap_a_${suffix}`);
    await seedClaim(adminB, siteB, `ap_b_${suffix}`);
    await seedClaim(admin, siteC, `ap_c_${suffix}`);
    // Stale copies of routed sites, and an unresolvable site, on the default database.
    await seedClaim(admin, siteA, `ap_copy_a_${suffix}`);
    await seedClaim(admin, siteB, `ap_copy_b_${suffix}`);
    await seedClaim(admin, siteD, `ap_d_${suffix}`);

    providerA = new PostgresDatabaseProvider(withDatabase(url, dbNameA), withDatabase(url, dbNameA));
    providerB = new PostgresDatabaseProvider(withDatabase(url, dbNameB), withDatabase(url, dbNameB));
    resetPlatformSeamsForTests();
    registerPlatformSeams({
      database: {
        resolve: (_ctx, tenant) => {
          if (tenant.siteId === siteA) return providerA;
          if (tenant.siteId === siteB) return providerB;
          if (tenant.siteId === siteD) throw new Error('postgres://u:secret@db-d/none is down');
          return 'default';
        },
      },
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
  }, 600_000);

  afterAll(async () => {
    resetPlatformSeamsForTests();
    vi.restoreAllMocks();
    await Promise.allSettled([providerA?.close(), providerB?.close(), adminA?.end(), adminB?.end()]);
    if (admin) {
      await admin`DELETE FROM lumibase_agent_approvals WHERE site_id IN ${admin(sites)}`.catch(() => undefined);
      await admin`DELETE FROM lumibase_activity WHERE site_id IN ${admin(sites)}`.catch(() => undefined);
      await admin`DELETE FROM lumibase_sites WHERE id IN ${admin(sites)}`.catch(() => undefined);
      await admin`DELETE FROM lumibase_organizations WHERE id = ${orgId}`.catch(() => undefined);
      if (created) {
        await admin.unsafe(`DROP DATABASE IF EXISTS ${dbNameA} WITH (FORCE)`).catch(() => undefined);
        await admin.unsafe(`DROP DATABASE IF EXISTS ${dbNameB} WITH (FORCE)`).catch(() => undefined);
      }
      await admin.end();
    }
  }, 120_000);

  it('sweeps each site on its own database, and never a routed or unresolvable site on the default one', async () => {
    attachSiteDatabases({ db: systemDefault, runtime: {} as never, env: {} });
    const passes = await forEachSiteDatabase(
      systemDefault,
      (pass) => sweepStaleApprovalClaims({ db: pass.db, scope: pass.scope }),
      { tag: 'approval-claim-sweep' },
    );
    const swept = passes.flat().map((claim) => claim.approvalId);

    // Routed sites: swept on their own database.
    expect(await statusOf(adminA, `ap_a_${suffix}`)).toBe('failed');
    expect(await statusOf(adminB, `ap_b_${suffix}`)).toBe('failed');
    // A default site: swept on the default database.
    expect(await statusOf(admin, `ap_c_${suffix}`)).toBe('failed');
    // Stale copies of routed sites and the unresolvable site: untouched.
    expect(await statusOf(admin, `ap_copy_a_${suffix}`)).toBe('deciding');
    expect(await statusOf(admin, `ap_copy_b_${suffix}`)).toBe('deciding');
    expect(await statusOf(admin, `ap_d_${suffix}`)).toBe('deciding');

    expect(swept.filter((id) => id.endsWith(suffix)).sort()).toEqual(
      [`ap_a_${suffix}`, `ap_b_${suffix}`, `ap_c_${suffix}`].sort(),
    );
  });

  it('without a resolver the same sweep is one unscoped pass on the default database', async () => {
    resetPlatformSeamsForTests();
    const passes = await forEachSiteDatabase(systemDefault, (pass) =>
      sweepStaleApprovalClaims({ db: pass.db, scope: pass.scope }),
    );
    expect(passes).toHaveLength(1);
    // Now nothing excludes them: the copies and site-d are swept where they are.
    expect(await statusOf(admin, `ap_copy_a_${suffix}`)).toBe('failed');
    expect(await statusOf(admin, `ap_d_${suffix}`)).toBe('failed');
  });
});
