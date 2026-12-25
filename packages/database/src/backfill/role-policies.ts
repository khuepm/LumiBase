import { sql } from 'drizzle-orm';
import type { Database } from '../client';

/**
 * RBAC role-flag → policy-flag check and repair (#358).
 *
 * Since migration 0088 the permission evaluator reads `admin_access` /
 * `app_access` from policies only. Every role that carries a flag has one
 * flag-only "managed" policy (`policies.managed_role_id`) with exactly the same
 * two values, kept in step by the trigger `lumibase_roles_flag_policy_sync`;
 * migration 0088 creates them for existing roles. Nothing here is needed for a
 * normal upgrade. These helpers are the operator's check and repair:
 *
 * - `findUnbackfilledRoles` is the post-check: it MUST return no row. A row is
 *   a role whose flags do not reach the evaluator (the role would have lost
 *   admin / Studio access) or a managed policy that grants more than its role.
 * - `backfillRolePolicyFlags` re-runs the sync trigger for every role, which
 *   repairs both cases. Idempotent; never changes a role row.
 *
 * Both need the schema of migration 0088.
 *
 * Policies of the retired manual backfill keep the key prefix below. Migration
 * 0088 adopted the ones still pristine as managed policies; one an operator had
 * edited or re-used is an ordinary policy now and is left alone.
 */

export const LEGACY_POLICY_KEY_PREFIX = 'legacy_role_flags_';

export interface BackfillResult {
  /** Roles carrying a flag (`admin_access` or `app_access` true). */
  legacyRoleCount: number;
  /** Roles the post-check reported before the run (0 on a healthy database). */
  repaired: number;
  /** Managed policies after the run (one per flagged role). */
  managedPolicies: number;
}

export interface UnbackfilledRole {
  id: string;
  siteId: string;
  name: string;
  adminAccess: boolean;
  appAccess: boolean;
}

function rowsOf(result: unknown): Array<Record<string, unknown>> {
  return result as Array<Record<string, unknown>>;
}

/**
 * Post-check. Returns every role whose managed policy does not say exactly
 * what the role's flag columns say:
 *
 * - a flagged role with no managed policy, with one that carries other flag
 *   values or a guard (IP list, validity window, TFA): the role's access would
 *   not reach the evaluator (the evaluator counts a managed policy for its role
 *   with or without a `role_policies` row, so the row is not checked);
 * - an unflagged role that still has a managed policy: the policy would grant
 *   what the role does not.
 */
export async function findUnbackfilledRoles(db: Database): Promise<UnbackfilledRole[]> {
  const result = await db.execute(sql`
    SELECT r.id, r.site_id, r.name, r.admin_access, r.app_access
    FROM lumibase_roles r
    WHERE (
      (r.admin_access OR r.app_access)
      AND NOT EXISTS (
        SELECT 1
        FROM lumibase_policies p
        WHERE p.managed_role_id = r.id
          AND p.site_id = r.site_id
          AND p.admin_access = r.admin_access
          AND p.app_access = r.app_access
          AND p.enforce_tfa = false
          AND p.ip_allow = '[]'::jsonb
          AND p.ip_deny = '[]'::jsonb
          AND p.valid_from IS NULL
          AND p.valid_until IS NULL
      )
    ) OR (
      NOT (r.admin_access OR r.app_access)
      AND EXISTS (SELECT 1 FROM lumibase_policies p WHERE p.managed_role_id = r.id)
    )
    ORDER BY r.site_id, r.id
  `);

  return rowsOf(result).map((row) => ({
    id: String(row.id),
    siteId: String(row.site_id),
    name: String(row.name),
    adminAccess: Boolean(row.admin_access),
    appAccess: Boolean(row.app_access),
  }));
}

/**
 * Repair: fire the sync trigger for every role that carries a flag or has a
 * managed policy. `SET admin_access = admin_access` names the column, which is
 * what fires the trigger, and changes no value.
 */
export async function backfillRolePolicyFlags(db: Database): Promise<BackfillResult> {
  const before = await findUnbackfilledRoles(db);

  await db.execute(sql`
    UPDATE lumibase_roles SET admin_access = admin_access
    WHERE admin_access OR app_access
       OR EXISTS (SELECT 1 FROM lumibase_policies p WHERE p.managed_role_id = lumibase_roles.id)
  `);

  const [counts] = rowsOf(
    await db.execute(sql`
      SELECT
        (SELECT count(*) FROM lumibase_roles WHERE admin_access OR app_access)::int AS flagged,
        (SELECT count(*) FROM lumibase_policies WHERE managed_role_id IS NOT NULL)::int AS managed
    `),
  );

  return {
    legacyRoleCount: Number(counts?.flagged ?? 0),
    repaired: before.length,
    managedPolicies: Number(counts?.managed ?? 0),
  };
}
