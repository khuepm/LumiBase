/** Isolated legacy schema: never truncate or migrate the caller's public DB. */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import postgres from 'postgres';
import { nanoid } from 'nanoid';

/**
 * Migration 0081 (#1250, items 22 and 4) on an install from before it, for a
 * rolling upgrade: the previous app keeps writing without naming the columns.
 */

const migration = readFileSync(new URL('../../drizzle/0081_account_state_signals.sql', import.meta.url), 'utf8');
const url = process.env.DATABASE_URL;

/** The subset of the 0080 schema 0081 touches. */
const LEGACY = `CREATE TABLE lumibase_users (id text PRIMARY KEY, email text NOT NULL, status text NOT NULL DEFAULT 'active');`;

describe.skipIf(!url)('account state signals migration 0081 (real PostgreSQL)', () => {
  it('backfills existing suspensions as admin, is re-runnable, and resets the proof on an address change', async () => {
    const db = postgres(url!, { max: 1 });
    const namespace = `state_signals_${nanoid(12).replace(/-/g, '_')}`;
    try {
      await db.unsafe(`CREATE SCHEMA "${namespace}"`);
      await db.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO "${namespace}", public`);
        await tx.unsafe(LEGACY);
        await tx`INSERT INTO lumibase_users (id, email, status)
          VALUES ('banned', 'banned@x.test', 'suspended'), ('ok', 'ok@x.test', 'active'), ('new', 'new@x.test', 'invited')`;

        await tx.unsafe(migration);
        await tx.unsafe(migration);

        const rows = await tx`SELECT id, suspended_by, email_verified_at FROM lumibase_users ORDER BY id`;
        expect(rows.map((r) => [r.id, r.suspended_by, r.email_verified_at])).toEqual([
          ['banned', 'admin', null],
          ['new', null, null],
          ['ok', null, null],
        ]);

        // The previous app version suspends without naming the column.
        await tx`UPDATE lumibase_users SET status = 'suspended' WHERE id = 'ok'`;
        expect((await tx`SELECT suspended_by FROM lumibase_users WHERE id = 'ok'`)[0]!.suspended_by).toBeNull();
        await expect(tx.savepoint((sp) => sp`UPDATE lumibase_users SET suspended_by = 'nobody' WHERE id = 'ok'`)).rejects.toThrow(/users_suspended_by_check/);

        // A writer that lifts a suspension without naming the column (the
        // previous app version, SCIM) leaves no stale source behind: a later
        // suspension that names none reads as an administrator's, not as the
        // earlier source's.
        await tx`UPDATE lumibase_users SET suspended_by = 'directory_sync' WHERE id = 'ok'`;
        await tx`UPDATE lumibase_users SET status = 'active' WHERE id = 'ok'`;
        expect((await tx`SELECT suspended_by FROM lumibase_users WHERE id = 'ok'`)[0]!.suspended_by).toBeNull();
        await tx`UPDATE lumibase_users SET status = 'suspended' WHERE id = 'ok'`;
        expect((await tx`SELECT suspended_by FROM lumibase_users WHERE id = 'ok'`)[0]!.suspended_by).toBeNull();
        // A source on a row that is not suspended never sticks.
        await tx`UPDATE lumibase_users SET status = 'active', suspended_by = 'anomaly' WHERE id = 'ok'`;
        expect((await tx`SELECT suspended_by FROM lumibase_users WHERE id = 'ok'`)[0]!.suspended_by).toBeNull();

        // A proof is for one address.
        await tx`UPDATE lumibase_users SET email_verified_at = now() WHERE id = 'new'`;
        await tx`UPDATE lumibase_users SET email = 'NEW@x.test' WHERE id = 'new'`;
        expect((await tx`SELECT email_verified_at FROM lumibase_users WHERE id = 'new'`)[0]!.email_verified_at).not.toBeNull();
        await tx`UPDATE lumibase_users SET email = 'other@x.test' WHERE id = 'new'`;
        expect((await tx`SELECT email_verified_at FROM lumibase_users WHERE id = 'new'`)[0]!.email_verified_at).toBeNull();
      });
    } finally {
      await db.unsafe(`DROP SCHEMA IF EXISTS "${namespace}" CASCADE`);
      await db.end();
    }
  });
});
