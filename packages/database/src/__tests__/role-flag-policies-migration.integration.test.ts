/** Isolated legacy schema: never truncate or migrate the caller's public DB. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { nanoid } from 'nanoid';

/**
 * Migration 0088 (#358) on an install from before it: role flags are
 * materialised as managed flag-only policies so the evaluator can read
 * policies alone.
 *
 * The two properties the migration owes, each asserted for every principal of
 * a seeded legacy site by comparing the OLD rule (`role column OR policy`)
 * with the NEW rule (policy only):
 *
 *   - nobody GAINS admin / Studio access through the migration
 *   - nobody LOSES it
 */

const migration = readFileSync(new URL('../../drizzle/0088_role_flag_policies.sql', import.meta.url), 'utf8');
const url = process.env.DATABASE_URL;

/** The subset of the 0084 schema that 0088 touches. */
const LEGACY = `
CREATE TABLE lumibase_sites (id text PRIMARY KEY);
INSERT INTO lumibase_sites (id) VALUES ('s1'), ('s2');
CREATE TABLE lumibase_roles (
  id text PRIMARY KEY, site_id text NOT NULL REFERENCES lumibase_sites(id) ON DELETE CASCADE, key text, system_key text, name text NOT NULL,
  parent_id text, admin_access boolean NOT NULL DEFAULT false, app_access boolean NOT NULL DEFAULT true,
  CONSTRAINT roles_public_least_privilege CHECK (system_key IS DISTINCT FROM 'public' OR (admin_access = false AND app_access = false))
);
CREATE TABLE lumibase_policies (
  id text PRIMARY KEY, site_id text NOT NULL REFERENCES lumibase_sites(id) ON DELETE CASCADE, key text, name text NOT NULL, icon text, description text,
  admin_access boolean NOT NULL DEFAULT false, app_access boolean NOT NULL DEFAULT false,
  enforce_tfa boolean NOT NULL DEFAULT false, ip_allow jsonb NOT NULL DEFAULT '[]', ip_deny jsonb NOT NULL DEFAULT '[]',
  valid_from timestamp, valid_until timestamp, rules jsonb NOT NULL DEFAULT '{}', created_at timestamp NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX policies_site_key_unique ON lumibase_policies (site_id, key);
CREATE TABLE lumibase_role_policies (
  role_id text NOT NULL REFERENCES lumibase_roles(id) ON DELETE CASCADE,
  policy_id text NOT NULL REFERENCES lumibase_policies(id) ON DELETE CASCADE,
  priority integer NOT NULL DEFAULT 100, PRIMARY KEY (role_id, policy_id)
);
CREATE TABLE lumibase_user_policies (user_id text NOT NULL, site_id text NOT NULL, policy_id text NOT NULL REFERENCES lumibase_policies(id) ON DELETE CASCADE, priority integer NOT NULL DEFAULT 100);
CREATE TABLE lumibase_api_key_policies (api_key_id text NOT NULL, site_id text NOT NULL, policy_id text NOT NULL REFERENCES lumibase_policies(id) ON DELETE CASCADE, priority integer NOT NULL DEFAULT 100);
CREATE TABLE lumibase_permissions (id text PRIMARY KEY, site_id text NOT NULL, policy_id text NOT NULL REFERENCES lumibase_policies(id) ON DELETE CASCADE, collection text NOT NULL, action text NOT NULL);
`;

/**
 * Effective flags of every role, by the rule before 0088 (`legacy`: role
 * column OR an attached policy) and by the rule after it (`policyOnly`).
 * Guards are ignored on both sides: no seeded policy has one except where a
 * case says so, and that case asserts on rows directly.
 */
const EFFECTIVE = `
SELECT r.id,
  (r.admin_access OR COALESCE(bool_or(p.admin_access), false)) AS legacy_admin,
  (r.app_access OR COALESCE(bool_or(p.app_access), false)) AS legacy_app,
  COALESCE(bool_or(p.admin_access), false) AS policy_admin,
  COALESCE(bool_or(p.app_access), false) AS policy_app
FROM lumibase_roles r
LEFT JOIN lumibase_role_policies rp ON rp.role_id = r.id
LEFT JOIN lumibase_policies p ON p.id = rp.policy_id
GROUP BY r.id ORDER BY r.id`;

describe.skipIf(!url)('role flag policies migration 0088 (real PostgreSQL)', () => {
  async function inSchema(run: (tx: postgres.TransactionSql) => Promise<void>) {
    const db = postgres(url!, { max: 1, onnotice: () => undefined });
    const namespace = `role_flags_${nanoid(12).replace(/[^a-zA-Z0-9]/g, '_')}`;
    try {
      await db.unsafe(`CREATE SCHEMA "${namespace}"`);
      await db.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${namespace}", public`);
        await tx.unsafe(LEGACY);
        await run(tx);
      });
    } finally {
      await db.unsafe(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
      await db.end();
    }
  }

  async function seed(tx: postgres.TransactionSql) {
    await tx`INSERT INTO lumibase_roles (id, site_id, key, system_key, name, admin_access, app_access) VALUES
      ('r_admin',   's1', 'administrator', 'administrator', 'Administrator', true,  true),
      ('r_api',     's1', 'api-admin',     NULL,            'API admin',     true,  false),
      ('r_member',  's1', 'member',        'member',        'Member',        false, true),
      ('r_sub',     's1', 'subscriber',    'subscriber',    'Subscriber',    false, false),
      ('r_public',  's1', 'public',        'public',        'Public',        false, false),
      ('r_polonly', 's1', 'pol-only',      NULL,            'Policy admin',  false, false),
      ('r_done',    's1', 'done',          NULL,            'Backfilled',    true,  true),
      ('r_edited',  's1', 'edited',        NULL,            'Edited',        false, true),
      ('r_other',   's2', 'administrator', 'administrator', 'Administrator', true,  true)`;
    await tx`INSERT INTO lumibase_policies (id, site_id, key, name, admin_access, app_access, enforce_tfa) VALUES
      ('p_admin',  's1', 'policy_admin', 'Admin policy', true, true, false),
      ('p_read',   's1', 'readers',      'Readers',      false, false, false),
      ('p_done',   's1', 'legacy_role_flags_done_r_done',     'Legacy role flags: Backfilled', true, true, false),
      ('p_edited', 's1', 'legacy_role_flags_edited_r_edited', 'Legacy role flags: Edited',     true, true, true)`;
    await tx`INSERT INTO lumibase_role_policies (role_id, policy_id, priority) VALUES
      ('r_polonly', 'p_admin', 0), ('r_member', 'p_read', 0), ('r_sub', 'p_read', 0),
      ('r_done', 'p_done', 5), ('r_edited', 'p_edited', 5)`;
  }

  it('changes nobody\'s effective flags, in either direction, and is re-runnable', async () => {
    await inSchema(async (tx) => {
      await seed(tx);
      const before = await tx.unsafe(EFFECTIVE);

      await tx.unsafe(migration);
      const after = await tx.unsafe(EFFECTIVE);
      const policyCount = (await tx`SELECT count(*)::int AS n FROM lumibase_policies`)[0]!.n;

      for (const role of after) {
        const was = before.find((r) => r.id === role.id)!;
        // The NEW rule (policy only), after the migration, equals the OLD rule
        // (column OR policy), before it. Equality is both directions at once.
        expect([role.id, role.policy_admin, role.policy_app]).toEqual([role.id, was.legacy_admin, was.legacy_app]);
      }
      // Explicit, so a broken EFFECTIVE query cannot make the loop vacuous.
      const flags = Object.fromEntries(after.map((r) => [r.id, [r.policy_admin, r.policy_app]]));
      expect(flags).toEqual({
        r_admin: [true, true],
        r_api: [true, false],
        r_member: [false, true],
        r_sub: [false, false],
        r_public: [false, false],
        r_polonly: [true, true],
        r_done: [true, true],
        r_edited: [true, true],
        r_other: [true, true],
      });

      await tx.unsafe(migration);
      expect(await tx.unsafe(EFFECTIVE)).toEqual(after);
      expect((await tx`SELECT count(*)::int AS n FROM lumibase_policies`)[0]!.n).toBe(policyCount);
    });
  });

  it('creates one guard-free, row-free managed policy per flagged role, in the role\'s site, and none otherwise', async () => {
    await inSchema(async (tx) => {
      await seed(tx);
      await tx.unsafe(migration);
      const managed = await tx`
        SELECT p.managed_role_id, p.site_id, p.admin_access, p.app_access, p.enforce_tfa, p.ip_allow, p.ip_deny,
               p.valid_from, p.valid_until, p.rules,
               (SELECT count(*)::int FROM lumibase_permissions pm WHERE pm.policy_id = p.id) AS perms,
               (SELECT array_agg(rp.role_id) FROM lumibase_role_policies rp WHERE rp.policy_id = p.id) AS roles
        FROM lumibase_policies p WHERE p.managed_role_id IS NOT NULL ORDER BY p.managed_role_id`;
      expect(managed.map((m) => m.managed_role_id)).toEqual(['r_admin', 'r_api', 'r_done', 'r_edited', 'r_member', 'r_other']);
      for (const m of managed) {
        expect(m.roles).toEqual([m.managed_role_id]);
        expect([m.enforce_tfa, m.ip_allow, m.ip_deny, m.valid_from, m.valid_until, m.rules, m.perms]).toEqual([false, [], [], null, null, {}, 0]);
      }
      expect(managed.find((m) => m.managed_role_id === 'r_other')!.site_id).toBe('s2');
      expect(managed.find((m) => m.managed_role_id === 'r_api')).toMatchObject({ admin_access: true, app_access: false });
      expect(managed.find((m) => m.managed_role_id === 'r_member')).toMatchObject({ admin_access: false, app_access: true });
    });
  });

  it('adopts a pristine manual-backfill policy and leaves an edited one alone', async () => {
    await inSchema(async (tx) => {
      await seed(tx);
      await tx.unsafe(migration);
      // Pristine: adopted, no second policy for the role.
      expect((await tx`SELECT id FROM lumibase_policies WHERE managed_role_id = 'r_done'`).map((r) => r.id)).toEqual(['p_done']);
      // Edited (flags differ from the role, TFA on): still an ordinary policy
      // granting what it granted, and the role got its own managed one.
      const edited = (await tx`SELECT managed_role_id, admin_access, enforce_tfa FROM lumibase_policies WHERE id = 'p_edited'`)[0]!;
      expect(edited).toMatchObject({ managed_role_id: null, admin_access: true, enforce_tfa: true });
      const own = (await tx`SELECT id, admin_access, app_access FROM lumibase_policies WHERE managed_role_id = 'r_edited'`)[0]!;
      expect(own).toMatchObject({ admin_access: false, app_access: true });
      expect(own.id).not.toBe('p_edited');
    });
  });

  it('keeps following every later write to the role columns, whoever makes it', async () => {
    await inSchema(async (tx) => {
      await seed(tx);
      await tx.unsafe(migration);
      const managedOf = async (roleId: string) =>
        (await tx`SELECT admin_access, app_access, name FROM lumibase_policies WHERE managed_role_id = ${roleId}`)[0] ?? null;

      // Revoke: the previous app version clears the column and names nothing else.
      await tx`UPDATE lumibase_roles SET admin_access = false WHERE id = 'r_admin'`;
      expect(await managedOf('r_admin')).toMatchObject({ admin_access: false, app_access: true });
      await tx`UPDATE lumibase_roles SET app_access = false WHERE id = 'r_admin'`;
      expect(await managedOf('r_admin')).toBeNull();

      // Grant on an existing role, and on a brand-new one.
      await tx`UPDATE lumibase_roles SET admin_access = true WHERE id = 'r_sub'`;
      expect(await managedOf('r_sub')).toMatchObject({ admin_access: true, app_access: false });
      await tx`INSERT INTO lumibase_roles (id, site_id, name, admin_access, app_access) VALUES ('r_new', 's1', 'New', true, true)`;
      expect(await managedOf('r_new')).toMatchObject({ admin_access: true, app_access: true, name: 'Role flags: New' });
      await tx`INSERT INTO lumibase_roles (id, site_id, name, admin_access, app_access) VALUES ('r_plain', 's1', 'Plain', false, false)`;
      expect(await managedOf('r_plain')).toBeNull();

      // A guard smuggled onto the managed policy is wiped on the next sync.
      await tx`UPDATE lumibase_policies SET enforce_tfa = true, ip_allow = '["10.0.0.1"]' WHERE managed_role_id = 'r_new'`;
      await tx`UPDATE lumibase_roles SET name = 'Renamed' WHERE id = 'r_new'`;
      const resynced = (await tx`SELECT enforce_tfa, ip_allow, name FROM lumibase_policies WHERE managed_role_id = 'r_new'`)[0]!;
      expect(resynced).toMatchObject({ enforce_tfa: false, ip_allow: [], name: 'Role flags: Renamed' });

      // Deleting the role removes its managed policy.
      await tx`DELETE FROM lumibase_roles WHERE id = 'r_new'`;
      expect(await managedOf('r_new')).toBeNull();

      // The public role can never be flagged, so it can never be managed.
      await expect(tx.savepoint((sp) => sp`UPDATE lumibase_roles SET admin_access = true WHERE id = 'r_public'`)).rejects.toThrow(/roles_public_least_privilege/);
      expect(await managedOf('r_public')).toBeNull();
    });
  });

  it('restores a managed policy that another writer deleted or edited, and never blocks a site delete', async () => {
    await inSchema(async (tx) => {
      await seed(tx);
      await tx.unsafe(migration);
      const managedOf = async (roleId: string) =>
        (await tx`SELECT id, admin_access, app_access, enforce_tfa, valid_until FROM lumibase_policies WHERE managed_role_id = ${roleId}`)[0] ?? null;
      const linked = async (roleId: string) =>
        (await tx`SELECT count(*)::int AS n FROM lumibase_role_policies rp JOIN lumibase_policies p ON p.id = rp.policy_id WHERE rp.role_id = ${roleId} AND p.managed_role_id = ${roleId}`)[0]!.n;

      // Deleted by a writer that does not know it is managed: admin is not lost.
      await tx`DELETE FROM lumibase_policies WHERE managed_role_id = 'r_admin'`;
      expect(await managedOf('r_admin')).toMatchObject({ admin_access: true, app_access: true });
      expect(await linked('r_admin')).toBe(1);

      // Flag cleared on the policy by hand: restored, so the column and the
      // policy cannot disagree in the "lost admin" direction ...
      await tx`UPDATE lumibase_policies SET admin_access = false WHERE managed_role_id = 'r_api'`;
      expect(await managedOf('r_api')).toMatchObject({ admin_access: true, app_access: false });
      // ... nor in the "gained admin" direction.
      await tx`UPDATE lumibase_policies SET admin_access = true WHERE managed_role_id = 'r_member'`;
      expect(await managedOf('r_member')).toMatchObject({ admin_access: false, app_access: true });
      // An expiry that would silently end admin later is removed too.
      await tx`UPDATE lumibase_policies SET valid_until = now() - interval '1 day', enforce_tfa = true WHERE managed_role_id = 'r_admin'`;
      expect(await managedOf('r_admin')).toMatchObject({ enforce_tfa: false, valid_until: null });

      // Un-marking it leaves an ordinary policy behind and the role gets a new one.
      const before = (await managedOf('r_other'))!.id;
      await tx`UPDATE lumibase_policies SET managed_role_id = NULL WHERE id = ${before}`;
      const after = await managedOf('r_other');
      expect(after).toMatchObject({ admin_access: true, app_access: true });
      expect(after!.id).not.toBe(before);

      // Whole-site delete cascades through roles and policies in either order.
      await tx`DELETE FROM lumibase_sites WHERE id = 's2'`;
      expect((await tx`SELECT count(*)::int AS n FROM lumibase_policies WHERE site_id = 's2'`)[0]!.n).toBe(0);
      expect((await tx`SELECT count(*)::int AS n FROM lumibase_roles WHERE site_id = 's2'`)[0]!.n).toBe(0);
    });
  });
});
