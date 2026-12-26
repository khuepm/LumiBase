/** Isolated schema: never truncate or migrate the caller's public DB. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { nanoid } from 'nanoid';

/**
 * Migration 0095 on an install that holds duplicate installed copies of a
 * marketplace extension. It runs as the role the docs prescribe for
 * migrations: the table owner, NOSUPERUSER NOBYPASSRLS, with row level
 * security FORCED on `lumibase_extensions` as `rls-policies.sql` leaves it.
 */

const migration = readFileSync(new URL('../../drizzle/0095_extensions_site_slug_unique.sql', import.meta.url), 'utf8');
const url = process.env.DATABASE_URL;

/** The columns of the 0094 schema that matter here. */
const LEGACY = `
CREATE TABLE lumibase_sites (id text PRIMARY KEY);
INSERT INTO lumibase_sites (id) VALUES ('s1'), ('s2');
CREATE TABLE lumibase_extensions (
  id text PRIMARY KEY, site_id text REFERENCES lumibase_sites(id) ON DELETE CASCADE,
  name text NOT NULL, version text NOT NULL, enabled boolean NOT NULL DEFAULT false,
  capabilities jsonb NOT NULL DEFAULT '[]', marketplace_slug text, created_at timestamp NOT NULL DEFAULT now()
);
CREATE TABLE lumibase_agent_tools (id text PRIMARY KEY, site_id text, name text NOT NULL, extension_id text);
`;

const FORCE_RLS = `
ALTER TABLE lumibase_extensions ENABLE ROW LEVEL SECURITY;
ALTER TABLE lumibase_extensions FORCE ROW LEVEL SECURITY;
CREATE POLICY site_isolation ON lumibase_extensions AS RESTRICTIVE FOR ALL TO PUBLIC
  USING (site_id IS NULL OR site_id = NULLIF(current_setting('app.site_id', true), ''))
  WITH CHECK (site_id IS NULL OR site_id = NULLIF(current_setting('app.site_id', true), ''));
CREATE POLICY site_isolation_permit ON lumibase_extensions AS PERMISSIVE FOR ALL TO PUBLIC
  USING (site_id IS NULL OR site_id = NULLIF(current_setting('app.site_id', true), ''))
  WITH CHECK (site_id IS NULL OR site_id = NULLIF(current_setting('app.site_id', true), ''));
`;

describe.skipIf(!url)('extensions site/slug unique migration 0095 (real PostgreSQL, forced RLS)', () => {
  /**
   * Runs `body` as a non-superuser owner in a throwaway schema. `asAdmin`
   * reads with the connecting role, which is not subject to the policies.
   */
  async function asOwner(
    seed: string,
    body: (tx: postgres.TransactionSql, asAdmin: <T>(query: string) => Promise<T[]>) => Promise<void>,
  ) {
    const db = postgres(url!, { max: 1, onnotice: () => undefined });
    const suffix = nanoid(12).replace(/[^a-zA-Z0-9]/g, '_').toLowerCase();
    const namespace = `ext_dedupe_${suffix}`;
    const role = `ext_owner_${suffix}`;
    try {
      await db.unsafe(`CREATE SCHEMA "${namespace}"`);
      await db.unsafe(`CREATE ROLE "${role}" NOLOGIN NOSUPERUSER NOBYPASSRLS`);
      await db.unsafe(`GRANT ALL ON SCHEMA "${namespace}" TO "${role}"`);
      await db.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${namespace}"`);
        await tx.unsafe(`SET LOCAL ROLE "${role}"`);
        await tx.unsafe(LEGACY);
        await tx.unsafe(seed);
        await tx.unsafe(FORCE_RLS);
        const asAdmin = async <T>(query: string): Promise<T[]> => {
          await tx.unsafe('RESET ROLE');
          try {
            return (await tx.unsafe(query)) as unknown as T[];
          } finally {
            await tx.unsafe(`SET LOCAL ROLE "${role}"`);
          }
        };
        await body(tx, asAdmin);
      });
    } finally {
      await db.unsafe(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
      await db.unsafe(`DROP ROLE IF EXISTS "${role}"`);
      await db.end();
    }
  }

  const DUPLICATES = `
INSERT INTO lumibase_extensions (id, site_id, name, version, enabled, capabilities, marketplace_slug, created_at) VALUES
  -- s1/x: the enabled copy with the highest version stays, whatever its age.
  ('s1_old_on',     's1', 'X', '1.2.0',  true,  '["items:read"]',             'x', '2026-01-01'),
  ('s1_new_on',     's1', 'X', '1.10.0', true,  '["items:read","items:write"]', 'x', '2026-02-01'),
  ('s1_newest_off', 's1', 'X', '2.0.0',  false, '["files:read"]',             'x', '2026-03-01'),
  -- s2/x: same version, none enabled: the newest stays.
  ('s2_first',      's2', 'X', '1.0.0',  false, '[]', 'x', '2026-01-01'),
  ('s2_second',     's2', 'X', '1.0.0',  false, '[]', 'x', '2026-02-01'),
  -- Not duplicates: another slug, no slug, catalog rows.
  ('s2_other',      's2', 'Y', '1.0.0',  true,  '[]', 'y', '2026-01-01'),
  ('s2_noslug_a',   's2', 'Z', '1.0.0',  false, '[]', NULL, '2026-01-01'),
  ('s2_noslug_b',   's2', 'Z', '1.0.0',  false, '[]', NULL, '2026-01-01'),
  ('cat_1',         NULL, 'X', '1.0.0',  false, '[]', 'x', '2026-01-01'),
  ('cat_2',         NULL, 'X', '1.1.0',  false, '[]', 'x', '2026-01-01');
INSERT INTO lumibase_agent_tools (id, site_id, name, extension_id) VALUES
  ('t_removed', 's1', 'x.search', 's1_old_on'),
  ('t_kept',    's1', 'x.write',  's1_new_on'),
  ('t_none',    's1', 'core',     NULL);
`;

  it('removes duplicates as a non-superuser owner under forced RLS, keeps a copy of each, and adds the index', async () => {
    await asOwner(DUPLICATES, async (tx, asAdmin) => {
      // The premise: this role sees no site row, only the catalog.
      const visible = await tx<{ id: string }[]>`SELECT id FROM lumibase_extensions ORDER BY id`;
      expect(visible.map((r) => r.id)).toEqual(['cat_1', 'cat_2']);

      await tx.unsafe(migration);

      const left = await asAdmin<{ id: string }>('SELECT id FROM lumibase_extensions ORDER BY id');
      expect(left.map((r) => r.id)).toEqual([
        'cat_1', 'cat_2', 's1_new_on', 's2_noslug_a', 's2_noslug_b', 's2_other', 's2_second',
      ]);

      // The copy that stays keeps its own grants: nothing is merged into it.
      const [kept] = await asAdmin<{ capabilities: string[]; enabled: boolean }>(
        `SELECT capabilities, enabled FROM lumibase_extensions WHERE id = 's1_new_on'`,
      );
      expect(kept).toEqual({ capabilities: ['items:read', 'items:write'], enabled: true });

      // Every removed row is recoverable, whole, with the copy that replaced it.
      const backup = await asAdmin<{ id: string; kept_id: string; capabilities: string[]; version: string }>(
        'SELECT id, kept_id, capabilities, version FROM lumibase_extensions_dedupe_0095 ORDER BY id',
      );
      expect(backup).toEqual([
        { id: 's1_newest_off', kept_id: 's1_new_on', capabilities: ['files:read'], version: '2.0.0' },
        { id: 's1_old_on', kept_id: 's1_new_on', capabilities: ['items:read'], version: '1.2.0' },
        { id: 's2_first', kept_id: 's2_second', capabilities: [], version: '1.0.0' },
      ]);

      const tools = await asAdmin<{ id: string; extension_id: string | null }>(
        'SELECT id, extension_id FROM lumibase_agent_tools ORDER BY id',
      );
      expect(tools).toEqual([
        { id: 't_kept', extension_id: 's1_new_on' },
        { id: 't_none', extension_id: null },
        { id: 't_removed', extension_id: 's1_new_on' },
      ]);

      // FORCE is back, and the copy table is closed to roles other than its owner.
      const [flags] = await asAdmin<{ ext: boolean; backup_rls: boolean }>(
        `SELECT (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'lumibase_extensions'::regclass) AS ext,
                (SELECT relrowsecurity FROM pg_class WHERE oid = 'lumibase_extensions_dedupe_0095'::regclass) AS backup_rls`,
      );
      expect(flags).toEqual({ ext: true, backup_rls: true });
      expect((await tx`SELECT id FROM lumibase_extensions ORDER BY id`).map((r) => r.id)).toEqual(['cat_1', 'cat_2']);

      // Re-runnable, and the index now refuses a second copy.
      await tx.unsafe(migration);
      expect((await asAdmin<{ n: number }>('SELECT count(*)::int AS n FROM lumibase_extensions_dedupe_0095'))[0]!.n).toBe(3);
      await tx.unsafe(`SET LOCAL app.site_id = 's1'`);
      await expect(
        tx.savepoint((sp) =>
          sp.unsafe(`INSERT INTO lumibase_extensions (id, site_id, name, version, marketplace_slug) VALUES ('again', 's1', 'X', '3.0.0', 'x')`),
        ),
      ).rejects.toMatchObject({ code: '23505' });
      // Several catalog versions of one slug, and rows without a slug, stay allowed.
      await tx.unsafe(`INSERT INTO lumibase_extensions (id, site_id, name, version, marketplace_slug) VALUES ('cat_3', NULL, 'X', '1.2.0', 'x')`);
    });
  });

  it('creates no copy table when nothing is duplicated', async () => {
    const seed = `INSERT INTO lumibase_extensions (id, site_id, name, version, marketplace_slug) VALUES
      ('a', 's1', 'X', '1.0.0', 'x'), ('b', 's2', 'X', '1.0.0', 'x'), ('c', NULL, 'X', '1.0.0', 'x');`;
    await asOwner(seed, async (tx, asAdmin) => {
      await tx.unsafe(migration);
      expect((await asAdmin<{ id: string }>('SELECT id FROM lumibase_extensions ORDER BY id')).map((r) => r.id)).toEqual(['a', 'b', 'c']);
      const [found] = await asAdmin<{ t: string | null }>(`SELECT to_regclass('lumibase_extensions_dedupe_0095')::text AS t`);
      expect(found!.t).toBeNull();
      const [forced] = await asAdmin<{ f: boolean }>(`SELECT relforcerowsecurity AS f FROM pg_class WHERE oid = 'lumibase_extensions'::regclass`);
      expect(forced!.f).toBe(true);
    });
  });
});
