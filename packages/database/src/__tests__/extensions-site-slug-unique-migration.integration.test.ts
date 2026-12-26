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
CREATE TABLE lumibase_agent_tools (
  id text PRIMARY KEY, site_id text, name text NOT NULL, extension_id text, enabled boolean NOT NULL DEFAULT true,
  updated_at timestamp NOT NULL DEFAULT now()
);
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
INSERT INTO lumibase_agent_tools (id, site_id, name, extension_id, enabled, updated_at) VALUES
  -- A name only removed copies have: the newest row moves to the kept copy.
  ('t_only_old',   's1', 'x.search', 's1_old_on',     true,  '2026-01-01'),
  ('t_only_new',   's1', 'x.search', 's1_newest_off', false, '2026-03-01'),
  -- A name the kept copy has too: the removed copy's newer row must not win.
  ('t_shared_kept','s1', 'x.write',  's1_new_on',     true,  '2026-02-01'),
  ('t_shared_gone','s1', 'x.write',  's1_old_on',     false, '2026-06-01'),
  ('t_none',       's1', 'core',     NULL,            true,  '2026-01-01');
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
      const backup = await asAdmin<{ id: string; kept_id: string; capabilities: string[]; version: string; enabled: boolean }>(
        `SELECT id, kept_id, "row"->'capabilities' AS capabilities, "row"->>'version' AS version, ("row"->>'enabled')::boolean AS enabled
         FROM lumibase_extensions_dedupe_0095 ORDER BY id`,
      );
      expect(backup).toEqual([
        { id: 's1_newest_off', kept_id: 's1_new_on', capabilities: ['files:read'], version: '2.0.0', enabled: false },
        { id: 's1_old_on', kept_id: 's1_new_on', capabilities: ['items:read'], version: '1.2.0', enabled: true },
        { id: 's2_first', kept_id: 's2_second', capabilities: [], version: '1.0.0', enabled: false },
      ]);

      // One tool row per name is left on the kept copy; its own row is the
      // only `x.write`, so its definition stays the effective one.
      const tools = await asAdmin<{ id: string; extension_id: string | null }>(
        'SELECT id, extension_id FROM lumibase_agent_tools ORDER BY id',
      );
      expect(tools).toEqual([
        { id: 't_none', extension_id: null },
        { id: 't_only_new', extension_id: 's1_new_on' },
        { id: 't_shared_kept', extension_id: 's1_new_on' },
      ]);
      const setAside = await asAdmin<{ id: string; extension_id: string; kept_extension_id: string; enabled: boolean }>(
        `SELECT id, extension_id, kept_extension_id, ("row"->>'enabled')::boolean AS enabled FROM lumibase_agent_tools_dedupe_0095 ORDER BY id`,
      );
      expect(setAside).toEqual([
        { id: 't_only_old', extension_id: 's1_old_on', kept_extension_id: 's1_new_on', enabled: true },
        { id: 't_shared_gone', extension_id: 's1_old_on', kept_extension_id: 's1_new_on', enabled: false },
      ]);

      // FORCE is back, and the copy tables are closed to roles other than their owner.
      const [flags] = await asAdmin<{ ext: boolean; backup_rls: boolean; tools_rls: boolean }>(
        `SELECT (SELECT relforcerowsecurity FROM pg_class WHERE oid = 'lumibase_extensions'::regclass) AS ext,
                (SELECT relrowsecurity FROM pg_class WHERE oid = 'lumibase_extensions_dedupe_0095'::regclass) AS backup_rls,
                (SELECT relrowsecurity FROM pg_class WHERE oid = 'lumibase_agent_tools_dedupe_0095'::regclass) AS tools_rls`,
      );
      expect(flags).toEqual({ ext: true, backup_rls: true, tools_rls: true });
      expect((await tx`SELECT id FROM lumibase_extensions ORDER BY id`).map((r) => r.id)).toEqual(['cat_1', 'cat_2']);
      expect((await tx`SELECT current_setting('lock_timeout') AS t`)[0]!.t).toBe('0');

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

  // Which copy stays, by version. Each case is one site/slug group of
  // disabled copies; `older` rows are created first.
  it.each([
    ['a release over a newer pre-release of the same numbers', [['1.0.0', 'old'], ['1.0.0-beta.1', 'new']], '1.0.0'],
    ['a higher pre-release over a lower release', [['1.0.0', 'new'], ['1.1.0-rc.1', 'old']], '1.1.0-rc.1'],
    ['numbers compared as numbers', [['1.9.0', 'new'], ['1.10.0', 'old']], '1.10.0'],
    ['a leading v ignored', [['1.5.0', 'new'], ['v2.0.0', 'old']], 'v2.0.0'],
    ['build metadata ignored', [['2.0.0+build.7', 'old'], ['1.9.9', 'new']], '2.0.0+build.7'],
    ['a version of the form over one that is not', [['latest', 'new'], ['0.0.1', 'old']], '0.0.1'],
    ['an empty version last', [['', 'new'], ['0.1.0', 'old']], '0.1.0'],
    ['the newest of two versions that are not of the form', [['latest', 'old'], ['nightly', 'new']], 'nightly'],
    ['the newest of two pre-releases of the same numbers', [['1.0.0-beta.2', 'old'], ['1.0.0-beta.1', 'new']], '1.0.0-beta.1'],
    ['two-part versions treated as not of the form', [['3.1', 'new'], ['1.0.0', 'old']], '1.0.0'],
  ] as const)('keeps %s', async (_label, copies, expected) => {
    const values = copies
      .map(([version, age], i) => `('c${i}', 's1', 'X', '${version}', false, 'x', '${age === 'old' ? '2026-01-01' : '2026-02-01'}')`)
      .join(', ');
    const seed = `INSERT INTO lumibase_extensions (id, site_id, name, version, enabled, marketplace_slug, created_at) VALUES ${values};`;
    await asOwner(seed, async (tx, asAdmin) => {
      await tx.unsafe(migration);
      const left = await asAdmin<{ version: string }>(`SELECT version FROM lumibase_extensions`);
      expect(left).toEqual([{ version: expected }]);
    });
  });

  it('keeps an enabled copy whatever its version', async () => {
    const seed = `INSERT INTO lumibase_extensions (id, site_id, name, version, enabled, marketplace_slug) VALUES
      ('on', 's1', 'X', 'latest', true, 'x'), ('off', 's1', 'X', '9.0.0', false, 'x');`;
    await asOwner(seed, async (tx, asAdmin) => {
      await tx.unsafe(migration);
      expect(await asAdmin<{ id: string }>('SELECT id FROM lumibase_extensions')).toEqual([{ id: 'on' }]);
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
