/** Isolated legacy schemas: never truncate or migrate the caller's public DB. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { nanoid } from 'nanoid';

/**
 * Migration 0080 (#1202) on a pre-pool install, for a rolling upgrade: the old
 * app keeps writing while it applies and until its last instance is replaced.
 */

const migration = readFileSync(new URL('../../drizzle/0080_identity_pools.sql', import.meta.url), 'utf8');
const url = process.env.DATABASE_URL;

/** The subset of the 0079 schema 0080 touches. */
const LEGACY = `
  CREATE TABLE lumibase_users (
    id text PRIMARY KEY, email text NOT NULL, email_canonical text, email_root text, external_id text);
  CREATE UNIQUE INDEX users_email_lower_unique ON lumibase_users (lower(email));
  CREATE UNIQUE INDEX users_email_canonical_unique ON lumibase_users (email_canonical);
  CREATE UNIQUE INDEX users_external_id_unique ON lumibase_users (external_id);
  CREATE TABLE lumibase_sites (id text PRIMARY KEY, email_identity_strict boolean NOT NULL DEFAULT false);
  CREATE TABLE lumibase_user_identities (
    id text PRIMARY KEY DEFAULT md5(random()::text),
    user_id text NOT NULL REFERENCES lumibase_users(id) ON DELETE CASCADE,
    issuer text NOT NULL, subject text NOT NULL);
  CREATE UNIQUE INDEX user_identities_issuer_subject_unique ON lumibase_user_identities (issuer, subject);
  CREATE TABLE lumibase_user_sites (
    user_id text NOT NULL REFERENCES lumibase_users(id) ON DELETE CASCADE,
    site_id text NOT NULL REFERENCES lumibase_sites(id) ON DELETE CASCADE,
    identity_key text, PRIMARY KEY (user_id, site_id));
  CREATE UNIQUE INDEX user_sites_site_identity_unique ON lumibase_user_sites (site_id, identity_key);`;

describe.skipIf(!url)('identity pools migration 0080 on a legacy install (real PostgreSQL)', () => {
  it('upgrades in place, is re-runnable, and keeps the old app writing', async () => {
    const db = postgres(url!, { max: 1 });
    const namespace = `pool_migration_${nanoid(12).replace(/-/g, '_')}`;
    try {
      await db.unsafe(`CREATE SCHEMA "${namespace}"`);
      await db.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${namespace}", public`);
        await tx.unsafe(LEGACY);
        await tx`INSERT INTO lumibase_users (id, email, email_canonical, email_root, external_id)
          VALUES ('alice', 'alice@x.test', 'alice@x.test', 'alice@x.test', 'idp|alice'),
                 ('bob', 'bob@x.test', 'bob@x.test', 'bob@x.test', NULL)`;
        await tx`INSERT INTO lumibase_user_identities (user_id, issuer, subject) VALUES ('alice', 'iss', 'sub-a')`;
        await tx`INSERT INTO lumibase_sites (id) VALUES ('site_plain'), ('site_shop')`;
        await tx`INSERT INTO lumibase_user_sites (user_id, site_id) VALUES ('alice', 'site_plain')`;

        await tx.unsafe(migration);
        await tx.unsafe(migration);

        // Pool table + the one default row, every existing row in it.
        expect((await tx`SELECT id FROM lumibase_identity_pools`).map((r) => r.id)).toEqual(['__default__']);
        expect((await tx`SELECT DISTINCT pool_id FROM lumibase_users`).map((r) => r.pool_id)).toEqual(['__default__']);
        expect((await tx`SELECT pool_id FROM lumibase_user_identities`).map((r) => r.pool_id)).toEqual(['__default__']);
        const nullable = await tx`SELECT table_name, is_nullable, column_default FROM information_schema.columns
          WHERE table_schema = ${namespace} AND column_name = 'pool_id' ORDER BY table_name`;
        expect(nullable.map((c) => [c.table_name, c.is_nullable])).toEqual([
          ['lumibase_user_identities', 'NO'],
          ['lumibase_users', 'NO'],
        ]);
        expect(String(nullable[1]!.column_default)).toContain('__default__');

        // Per-pool indexes in, under the global ones' names (an old instance
        // classifies a duplicate by name); no temporary name left behind.
        const indexes = (await tx`SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = ${namespace}`)
          .map((r) => [String(r.indexname), String(r.indexdef)] as const);
        const def = new Map(indexes);
        for (const [name, key] of [
          ['users_email_lower_unique', '(pool_id, lower(email))'],
          ['users_email_canonical_unique', '(pool_id, email_canonical)'],
          ['users_external_id_unique', '(pool_id, external_id)'],
          ['user_identities_issuer_subject_unique', '(pool_id, issuer, subject)'],
        ] as const) {
          expect(def.get(name)).toContain(key);
        }
        expect(def.has('users_id_pool_unique')).toBe(true);
        expect(indexes.filter(([name]) => name.endsWith('_0080') || name.includes('_pool_email') || name.includes('pool_issuer'))).toEqual([]);

        // The old app inserts without naming a pool: the default pool, still unique there.
        await tx`INSERT INTO lumibase_users (id, email, email_canonical) VALUES ('carol', 'carol@x.test', 'carol@x.test')`;
        expect((await tx`SELECT pool_id FROM lumibase_users WHERE id = 'carol'`)[0]!.pool_id).toBe('__default__');
        await expect(tx.savepoint((sp) => sp`INSERT INTO lumibase_users (id, email) VALUES ('alice2', 'ALICE@x.test')`))
          .rejects.toMatchObject({ code: '23505' });
        await tx`INSERT INTO lumibase_user_identities (user_id, issuer, subject) VALUES ('carol', 'iss', 'sub-c')`;
        expect((await tx`SELECT pool_id FROM lumibase_user_identities WHERE user_id = 'carol'`)[0]!.pool_id).toBe('__default__');
        await expect(tx.savepoint((sp) => sp`INSERT INTO lumibase_user_identities (user_id, issuer, subject) VALUES ('bob', 'iss', 'sub-a')`))
          .rejects.toMatchObject({ code: '23505' });
        // The documented limit of the rolling window: the old app's
        // ON CONFLICT (external_id) can no longer be inferred.
        await expect(tx.savepoint((sp) => sp`INSERT INTO lumibase_users (id, email, external_id) VALUES ('dan', 'dan@x.test', 'idp|dan')
          ON CONFLICT (external_id) DO NOTHING`)).rejects.toMatchObject({ code: '42P10' });

        // A second pool: same address, separate account; memberships must be compatible.
        await tx`INSERT INTO lumibase_identity_pools (id, name) VALUES ('pool_shop', 'Shop')`;
        await tx`UPDATE lumibase_sites SET end_user_pool_id = 'pool_shop' WHERE id = 'site_shop'`;
        await tx`INSERT INTO lumibase_users (id, email, email_canonical, email_root, external_id, pool_id)
          VALUES ('alice_shop', 'alice@x.test', 'alice@x.test', 'alice@x.test', 'idp|alice', 'pool_shop')`;
        await tx`INSERT INTO lumibase_user_identities (user_id, issuer, subject) VALUES ('alice_shop', 'iss', 'sub-a')`;
        expect((await tx`SELECT pool_id FROM lumibase_user_identities WHERE user_id = 'alice_shop'`)[0]!.pool_id).toBe('pool_shop');
        await expect(tx.savepoint((sp) => sp`INSERT INTO lumibase_user_sites (user_id, site_id) VALUES ('alice_shop', 'site_plain')`))
          .rejects.toMatchObject({ code: '23514', constraint_name: 'user_sites_pool_compatible' });
        await tx`INSERT INTO lumibase_user_sites (user_id, site_id) VALUES ('alice_shop', 'site_shop'), ('alice', 'site_shop')`;
        await expect(tx.savepoint((sp) => sp`UPDATE lumibase_sites SET end_user_pool_id = NULL WHERE id = 'site_shop'`))
          .rejects.toMatchObject({ code: '23514', constraint_name: 'user_sites_pool_compatible' });
        await expect(tx.savepoint((sp) => sp`UPDATE lumibase_users SET pool_id = '__default__' WHERE id = 'alice_shop'`))
          .rejects.toMatchObject({ code: '23514', constraint_name: 'users_pool_immutable' });
        await expect(tx.savepoint((sp) => sp`UPDATE lumibase_sites SET end_user_pool_id = '__default__' WHERE id = 'site_plain'`))
          .rejects.toMatchObject({ code: '23514' });
        await expect(tx.savepoint((sp) => sp`DELETE FROM lumibase_identity_pools WHERE id = 'pool_shop'`))
          .rejects.toMatchObject({ code: '23503' });

        // Strict-site key: default pool unchanged, other pools prefixed.
        await tx.unsafe(`CREATE TRIGGER user_sites_identity_key_trg BEFORE INSERT ON lumibase_user_sites
          FOR EACH ROW EXECUTE FUNCTION lumibase_user_sites_identity_key()`);
        await tx`INSERT INTO lumibase_sites (id, email_identity_strict, end_user_pool_id) VALUES ('site_strict', true, 'pool_shop')`;
        await tx`INSERT INTO lumibase_user_sites (user_id, site_id) VALUES ('alice', 'site_strict'), ('alice_shop', 'site_strict')`;
        const keys = await tx`SELECT user_id, identity_key FROM lumibase_user_sites WHERE site_id = 'site_strict' ORDER BY user_id`;
        expect(keys.map((k) => [k.user_id, k.identity_key])).toEqual([
          ['alice', 'alice@x.test'],
          ['alice_shop', 'pool_shop|alice@x.test'],
        ]);
      });
    } finally {
      await db.unsafe(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
      await db.end();
    }
  });
});
