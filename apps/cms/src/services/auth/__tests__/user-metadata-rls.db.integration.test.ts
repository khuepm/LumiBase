import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { and, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/postgres-js';
import postgres from 'postgres';
import { schema, userMetadata, type Database } from '@lumibase/database';
import { createSiteScopedSql } from '@lumibase/runtime';
import { connectDbIntegration, dbIntegrationUrl, hasDbIntegrationUrl } from '../../../__tests__/helpers/db-harness';
import { createRlsTestDatabase, type RlsTestDatabase } from '../../../test-utils/rls-roles';
import { readPublicMetadata, readUserMetadata, writeUserMetadata } from '../user-metadata';

/**
 * `lumibase_user_metadata` (auth custom metadata, migration 0078) under real
 * row-level security. The request connection is the NOSUPERUSER NOBYPASSRLS
 * app role scoped to one site, as `LUMIBASE_DB_RLS=enforce` serves a request.
 * Even when the service is handed another site's id — the application-level
 * `site_id` filter pointed the wrong way — the database must not let site A
 * read or write site B's rows.
 *
 * Skips without DATABASE_URL (see `__tests__/helpers/db-harness.ts`).
 */

const SITE_A = 'site_meta_rls_a';
const SITE_B = 'site_meta_rls_b';
const USER = 'usr_meta_rls';

describe.skipIf(!hasDbIntegrationUrl)('user metadata — site isolation under real RLS (DB integration)', () => {
  let fx: RlsTestDatabase;
  let appSql: ReturnType<typeof postgres>;
  let sysSql: ReturnType<typeof postgres>;
  let sys: Database;

  const scoped = (site: string) => drizzle(createSiteScopedSql(appSql, site), { schema }) as unknown as Database;
  const rowOf = async (site: string) =>
    (await sys.select().from(userMetadata).where(and(eq(userMetadata.siteId, site), eq(userMetadata.userId, USER))))[0];

  beforeAll(async () => {
    await connectDbIntegration('user-metadata-rls');
    fx = await createRlsTestDatabase(dbIntegrationUrl!);
    appSql = postgres(fx.appUrl, { max: 2, prepare: false, onnotice: () => {} });
    sysSql = postgres(fx.sysUrl, { max: 2, prepare: false, onnotice: () => {} });
    sys = drizzle(sysSql, { schema }) as unknown as Database;

    // Seeded through the SYSTEM role, which bypasses RLS as workers do.
    for (const site of [SITE_A, SITE_B]) {
      await sysSql`INSERT INTO lumibase_sites (organization_id, id, name) VALUES ((SELECT id FROM lumibase_organizations WHERE slug='default'), ${site}, ${site})`;
    }
    await sysSql`INSERT INTO lumibase_users (id, email, status) VALUES (${USER}, 'meta-rls@example.test', 'active')`;
    await writeUserMetadata(sys, SITE_A, USER, { publicMetadata: { plan: 'a' }, privateMetadata: { note: 'a-only' } });
    await writeUserMetadata(sys, SITE_B, USER, { publicMetadata: { plan: 'b' }, privateMetadata: { note: 'b-only' } });
  }, 180_000);

  afterAll(async () => {
    await appSql?.end({ timeout: 5 });
    await sysSql?.end({ timeout: 5 });
    await fx?.drop();
  }, 60_000);

  it('the table has RLS enabled and forced, with the site_isolation policy pair', async () => {
    const [flags] = (await sys.execute(
      sql`SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname = 'lumibase_user_metadata'`,
    )) as unknown as Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>;
    expect(flags).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    const policies = (await sys.execute(
      sql`SELECT policyname, permissive FROM pg_policies WHERE tablename = 'lumibase_user_metadata' ORDER BY policyname`,
    )) as unknown as Array<{ policyname: string; permissive: string }>;
    expect(policies).toEqual([
      { policyname: 'site_isolation', permissive: 'RESTRICTIVE' },
      { policyname: 'site_isolation_permit', permissive: 'PERMISSIVE' },
    ]);
  });

  it('site A reads its own row and nothing of site B, even when asked for B by id', async () => {
    const a = scoped(SITE_A);
    expect(await readUserMetadata(a, SITE_A, USER)).toEqual({ public: { plan: 'a' }, private: { note: 'a-only' } });
    expect(await readUserMetadata(a, SITE_B, USER)).toEqual({ public: {}, private: {} });
    expect(await readPublicMetadata(a, SITE_B, USER)).toEqual({});
    // No filter at all: still only A's row.
    expect((await a.select().from(userMetadata)).map((r) => r.siteId)).toEqual([SITE_A]);
  });

  it('site A cannot write a row for site B: the upsert is refused by WITH CHECK and B is unchanged', async () => {
    await expect(
      writeUserMetadata(scoped(SITE_A), SITE_B, USER, { privateMetadata: { note: 'forged by a' } }),
    ).rejects.toThrow();
    expect((await rowOf(SITE_B))?.privateMetadata).toEqual({ note: 'b-only' });
  });

  it('site A cannot update, re-home or delete site B’s row', async () => {
    const a = scoped(SITE_A);
    const updated = await a
      .update(userMetadata)
      .set({ publicMetadata: { plan: 'forged' } })
      .where(eq(userMetadata.siteId, SITE_B))
      .returning({ id: userMetadata.id });
    expect(updated).toEqual([]);
    // Moving its own row into site B is refused too.
    await expect(a.update(userMetadata).set({ siteId: SITE_B }).where(eq(userMetadata.siteId, SITE_A))).rejects.toThrow();
    const deleted = await a.delete(userMetadata).where(eq(userMetadata.siteId, SITE_B)).returning({ id: userMetadata.id });
    expect(deleted).toEqual([]);

    expect(await rowOf(SITE_B)).toMatchObject({ publicMetadata: { plan: 'b' }, privateMetadata: { note: 'b-only' } });
    expect((await rowOf(SITE_A))?.siteId).toBe(SITE_A);
  });

  it('site A writes its own row under RLS', async () => {
    const written = await writeUserMetadata(scoped(SITE_A), SITE_A, USER, { publicMetadata: { plan: 'a2' } });
    expect(written).toEqual({ public: { plan: 'a2' }, private: { note: 'a-only' } });
    expect((await rowOf(SITE_B))?.publicMetadata).toEqual({ plan: 'b' });
  });

  it('an unscoped app-role connection sees no metadata at all', async () => {
    const unscoped = drizzle(appSql, { schema }) as unknown as Database;
    expect(await unscoped.select().from(userMetadata)).toEqual([]);
  });
});
