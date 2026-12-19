#!/usr/bin/env tsx
/**
 * RBAC role-flag → policy-flag check and repair (#358).
 *
 * Migration 0086 makes policies the one source of `admin_access` /
 * `app_access` and creates a managed flag-only policy for every flagged role;
 * a database trigger keeps them in step. A normal upgrade needs nothing from
 * this script. It is the operator's post-check, and a repair for a database
 * where the triggers were disabled or the policy rows were restored by hand.
 * Never changes a role row.
 *
 * Usage:
 *   DATABASE_URL=... pnpm --filter @lumibase/database backfill:role-policies verify   # post-check only
 *   DATABASE_URL=... pnpm --filter @lumibase/database backfill:role-policies          # repair + verify
 *
 * There is no `rollback` command any more: the managed policies are restored
 * by the database as soon as they are deleted. The rollback of the migration
 * itself is the SQL in the header of `drizzle/0086_role_flag_policies.sql`.
 */
import { createDb } from '../src/client';
import { backfillRolePolicyFlags, findUnbackfilledRoles } from '../src/backfill/role-policies';

type Command = 'apply' | 'verify';

function parseCommand(argv: string[]): Command {
  const [command] = argv;
  switch (command) {
    case undefined:
    case 'apply':
      return 'apply';
    case 'verify':
    case 'check':
      return 'verify';
    case 'rollback':
      console.error(
        'Error: "rollback" was removed. Managed role-flag policies are restored by the database when deleted; ' +
          'to roll the migration back, run the SQL in the header of drizzle/0086_role_flag_policies.sql.',
      );
      process.exit(1);
    // eslint-disable-next-line no-fallthrough
    default:
      console.error(`Error: unknown command "${command}". Usage: backfill-role-policies [apply|verify]`);
      process.exit(1);
  }
}

async function main() {
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('Error: DATABASE_URL is required.');
    process.exit(1);
  }

  const command = parseCommand(process.argv.slice(2));
  const db = createDb(url);

  if (command === 'apply') {
    const result = await backfillRolePolicyFlags(db);
    console.log(
      `[backfill] Applied: ${result.legacyRoleCount} flagged roles, ` +
        `${result.repaired} repaired, ${result.managedPolicies} managed policies.`,
    );
  }

  const unbackfilled = await findUnbackfilledRoles(db);
  if (unbackfilled.length > 0) {
    console.error(`[backfill] POST-CHECK FAILED: ${unbackfilled.length} role(s) do not match their managed policy:`);
    for (const role of unbackfilled) {
      console.error(
        `  - ${role.id} (site=${role.siteId}, name=${role.name}, admin=${role.adminAccess}, app=${role.appAccess})`,
      );
    }
    process.exit(1);
  }
  console.log('[backfill] Post-check clean: every role matches its managed policy.');
}

main()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('[backfill] FAILED:', err);
    process.exit(1);
  });
