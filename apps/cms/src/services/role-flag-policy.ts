/**
 * Role flag policies (#358): where `admin_access` / `app_access` live.
 *
 * The elevation flags have ONE source, the policy. A role that carries a flag
 * in its `roles.admin_access` / `roles.app_access` column has a flag-only
 * "managed" policy with the same two values, written by the database trigger
 * `lumibase_roles_flag_policy_sync` (migration 0086) on every write to the
 * role, by any writer. The role columns stay as the way to SET the flags of a
 * role for one more minor; nothing decides access by reading them.
 *
 * This module is the shared read side:
 *
 * - {@link policyBindingsOfRoles}: the policies a set of roles confers. Every
 *   reader that asks "what does holding this role give" goes through it, so a
 *   managed policy counts even if its `role_policies` row was removed by a
 *   path that did not know about it.
 * - {@link elevationOfRoles}: the elevation flags those policies carry, for the
 *   screens that must refuse an elevated role (publishable keys, pooled end
 *   users, share links).
 * - {@link managedPolicyRefusal}: the 409 for an attempt to edit, re-attach,
 *   detach or delete a managed policy by hand.
 */

import { policies, rolePolicies, scopeSite, type Database } from '@lumibase/database';
import { and, eq, inArray, isNotNull } from 'drizzle-orm';

/** Priority the trigger gives the managed policy's `role_policies` row. */
export const MANAGED_POLICY_PRIORITY = 5;

export interface RolePolicyBinding {
  roleId: string;
  policyId: string;
  priority: number;
}

/**
 * Policies conferred by `roleIds`: their `role_policies` rows plus each role's
 * managed flag policy. Site-scoped on the managed side; callers scope the
 * policy rows themselves when they load them.
 */
export async function policyBindingsOfRoles(
  db: Database,
  siteId: string,
  roleIds: readonly string[],
): Promise<RolePolicyBinding[]> {
  if (roleIds.length === 0) return [];
  const ids = [...roleIds];
  const [bound, managed] = await Promise.all([
    db
      .select({
        roleId: rolePolicies.roleId,
        policyId: rolePolicies.policyId,
        priority: rolePolicies.priority,
      })
      .from(rolePolicies)
      .where(inArray(rolePolicies.roleId, ids)),
    db
      .select({ roleId: policies.managedRoleId, policyId: policies.id })
      .from(policies)
      .where(and(scopeSite(policies.siteId, siteId), inArray(policies.managedRoleId, ids))),
  ]);
  const seen = new Set(bound.map((row) => `${row.roleId}:${row.policyId}`));
  const out: RolePolicyBinding[] = [...bound];
  for (const row of managed) {
    if (!row.roleId || seen.has(`${row.roleId}:${row.policyId}`)) continue;
    out.push({ roleId: row.roleId, policyId: row.policyId, priority: MANAGED_POLICY_PRIORITY });
  }
  return out;
}

export interface ElevatedPolicy {
  id: string;
  name: string;
  adminAccess: boolean;
  appAccess: boolean;
}

/**
 * Policies conferred by `roleIds` that carry an elevation flag.
 *
 * Guards (IP, validity window) are deliberately ignored: a screen asks whether
 * the role COULD elevate a principal, not whether it does for this request.
 */
export async function elevationOfRoles(
  db: Database,
  siteId: string,
  roleIds: readonly string[],
): Promise<ElevatedPolicy[]> {
  const bindings = await policyBindingsOfRoles(db, siteId, roleIds);
  if (bindings.length === 0) return [];
  const rows = await db
    .select({
      id: policies.id,
      name: policies.name,
      adminAccess: policies.adminAccess,
      appAccess: policies.appAccess,
    })
    .from(policies)
    .where(
      and(
        scopeSite(policies.siteId, siteId),
        inArray(policies.id, [...new Set(bindings.map((b) => b.policyId))]),
      ),
    );
  return rows.filter((row) => row.adminAccess || row.appAccess);
}

/** The role a policy is the managed flag carrier of, or null. */
export async function managedRoleOf(
  db: Database,
  siteId: string,
  policyId: string,
): Promise<string | null> {
  const [row] = await db
    .select({ managedRoleId: policies.managedRoleId })
    .from(policies)
    .where(
      and(scopeSite(policies.siteId, siteId), eq(policies.id, policyId), isNotNull(policies.managedRoleId)),
    )
    .limit(1);
  return row?.managedRoleId ?? null;
}

/** 409 body for a hand edit of a managed policy. */
export function managedPolicyRefusal(roleId: string) {
  return {
    errors: [
      {
        code: 'ROLE_FLAG_POLICY_MANAGED',
        message:
          'This policy carries the Admin access / App access flags of a role and is kept in ' +
          'step with it automatically. Change the flags on the role instead ' +
          `(PATCH /api/v1/roles/${roleId}); to grant elevation another way, create a separate policy.`,
        roleId,
      },
    ],
  };
}
