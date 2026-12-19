/**
 * Role inheritance through `roles.parentId` (ADR-357, #357).
 *
 * A role inherits the **permission rows** of every policy attached to its
 * ancestors. Inheritance is additive: a child can only gain grants from a
 * parent, never lose one (the permission model has no deny rule to inherit),
 * and its own grants are OR-merged with the inherited ones exactly as two
 * policies on one role are.
 *
 * What does NOT inherit, by design:
 *
 * - `adminAccess` / `appAccess`, from the ancestor role column or from an
 *   ancestor's policy. An inherited admin bypass is the privilege-escalation
 *   shape #357 names: re-parenting a role would silently hand every member the
 *   bypass. Elevation is always attached to the role (or user/key) directly.
 * - Anything into the `public` role. Anonymous requests resolve to it and its
 *   grants are screened at attach time (read-only, no elevation flag); a parent
 *   would add grants that never went through that screen.
 *
 * What DOES inherit besides grants: restrictions. An inherited policy keeps its
 * own IP guard and validity window, and `enforceTfa` on it still requires a
 * TFA-verified session, so inheriting can tighten a principal but not loosen it.
 *
 * Every failure mode is fail-closed for the chain it is found in: a cycle or a
 * chain deeper than {@link ROLE_INHERITANCE_MAX_DEPTH} inherits nothing at all;
 * a parent pointer that resolves to no role of the site (deleted, or an id from
 * another site — the column has no foreign key) ends the chain there.
 */

/** Longest ancestor chain the evaluator follows. Deeper chains inherit nothing. */
export const ROLE_INHERITANCE_MAX_DEPTH = 8;

/** `system_key` of the anonymous role; duplicated here to avoid an import cycle. */
const PUBLIC_SYSTEM_KEY = 'public';

export interface RoleNode {
  id: string;
  parentId: string | null;
  systemKey?: string | null;
}

export interface InheritedRole {
  /** Ancestor role id. */
  id: string;
  /** 1 = parent of a directly held role, 2 = grandparent, … */
  depth: number;
  /** The directly held role whose chain reached this ancestor first. */
  via: string;
}

export type BrokenChainReason = 'cycle' | 'too_deep' | 'public_role';

export interface RoleAncestry {
  /** Ancestors that are not themselves held directly, nearest first. */
  inherited: InheritedRole[];
  /** Directly held roles whose chain was refused, with the reason. */
  broken: Array<{ roleId: string; reason: BrokenChainReason }>;
}

/**
 * Walk one role's parent pointers.
 *
 * Returns the ancestor ids nearest-first, or the reason the chain is refused.
 * `nodes` must hold only roles of ONE site: an id that is not in it is treated
 * as absent, which is what keeps a cross-site `parent_id` from being followed.
 */
export function ancestorChain(
  roleId: string,
  nodes: ReadonlyMap<string, RoleNode>,
): { ok: true; chain: string[] } | { ok: false; reason: BrokenChainReason } {
  const start = nodes.get(roleId);
  if (!start) return { ok: true, chain: [] };
  if (start.systemKey === PUBLIC_SYSTEM_KEY) {
    return start.parentId ? { ok: false, reason: 'public_role' } : { ok: true, chain: [] };
  }

  const chain: string[] = [];
  const seen = new Set<string>([roleId]);
  let cursor = start.parentId;
  while (cursor) {
    const node = nodes.get(cursor);
    if (!node) break; // dangling or cross-site pointer: nothing further to inherit
    if (seen.has(cursor)) return { ok: false, reason: 'cycle' };
    if (chain.length >= ROLE_INHERITANCE_MAX_DEPTH) return { ok: false, reason: 'too_deep' };
    seen.add(cursor);
    chain.push(cursor);
    cursor = node.parentId;
  }
  return { ok: true, chain };
}

/**
 * Resolve the inherited roles for a principal's directly held roles.
 *
 * A role held directly is never reported as inherited, so its flags and its
 * policies keep their direct standing even when it is also an ancestor of
 * another held role.
 */
export function resolveRoleAncestry(
  directRoleIds: readonly string[],
  nodes: ReadonlyMap<string, RoleNode>,
): RoleAncestry {
  const direct = new Set(directRoleIds);
  const inherited = new Map<string, InheritedRole>();
  const broken: RoleAncestry['broken'] = [];

  for (const roleId of directRoleIds) {
    const result = ancestorChain(roleId, nodes);
    if (!result.ok) {
      broken.push({ roleId, reason: result.reason });
      continue;
    }
    result.chain.forEach((id, index) => {
      if (direct.has(id)) return;
      const depth = index + 1;
      const existing = inherited.get(id);
      if (!existing || depth < existing.depth) inherited.set(id, { id, depth, via: roleId });
    });
  }

  return {
    inherited: [...inherited.values()].sort((a, b) => a.depth - b.depth || a.id.localeCompare(b.id)),
    broken,
  };
}

export type ParentRefusal =
  | 'ROLE_PARENT_SELF'
  | 'ROLE_PARENT_NOT_FOUND'
  | 'ROLE_PARENT_CYCLE'
  | 'ROLE_PARENT_TOO_DEEP'
  | 'ROLE_PARENT_PUBLIC';

export const PARENT_REFUSAL_MESSAGES: Record<ParentRefusal, string> = {
  ROLE_PARENT_SELF: 'A role cannot be its own parent.',
  ROLE_PARENT_NOT_FOUND: 'The parent role does not exist in this site.',
  ROLE_PARENT_CYCLE: 'This parent would make the role an ancestor of itself.',
  ROLE_PARENT_TOO_DEEP: `Role inheritance is limited to ${ROLE_INHERITANCE_MAX_DEPTH} levels.`,
  ROLE_PARENT_PUBLIC:
    'The public (anonymous) role cannot inherit from another role: its grants are screened one by one.',
};

/**
 * Decide whether `roleId` may take `parentId` as its parent.
 *
 * Checks the whole tree the change would produce, not only the new edge: the
 * role's existing descendants get one level deeper too, so the deepest of them
 * must still fit under the limit.
 *
 * `roleId` is null for a role that is being created (it has no descendants).
 */
export function checkParentAssignment(
  roleId: string | null,
  parentId: string,
  nodes: ReadonlyMap<string, RoleNode>,
  role?: { systemKey?: string | null },
): ParentRefusal | null {
  if (roleId !== null && roleId === parentId) return 'ROLE_PARENT_SELF';
  if (!nodes.has(parentId)) return 'ROLE_PARENT_NOT_FOUND';
  const systemKey = role?.systemKey ?? (roleId ? nodes.get(roleId)?.systemKey : null);
  if (systemKey === PUBLIC_SYSTEM_KEY) return 'ROLE_PARENT_PUBLIC';

  // Ancestors of the proposed parent, on the current tree.
  const above = ancestorChain(parentId, nodes);
  if (!above.ok) return above.reason === 'too_deep' ? 'ROLE_PARENT_TOO_DEEP' : 'ROLE_PARENT_CYCLE';
  if (roleId !== null && above.chain.includes(roleId)) return 'ROLE_PARENT_CYCLE';

  const below = roleId === null ? 0 : subtreeHeight(roleId, nodes);
  // parent (1) + its ancestors + the deepest descendant path under the role.
  if (1 + above.chain.length + below > ROLE_INHERITANCE_MAX_DEPTH) return 'ROLE_PARENT_TOO_DEEP';
  return null;
}

/** Longest downward path from `roleId` to a descendant, in edges. */
function subtreeHeight(roleId: string, nodes: ReadonlyMap<string, RoleNode>): number {
  const children = new Map<string, string[]>();
  for (const node of nodes.values()) {
    if (!node.parentId) continue;
    const list = children.get(node.parentId) ?? [];
    list.push(node.id);
    children.set(node.parentId, list);
  }
  const visiting = new Set<string>();
  const height = (id: string): number => {
    if (visiting.has(id)) return ROLE_INHERITANCE_MAX_DEPTH + 1; // existing cycle: refuse
    visiting.add(id);
    let best = 0;
    for (const child of children.get(id) ?? []) best = Math.max(best, 1 + height(child));
    visiting.delete(id);
    return best;
  };
  return height(roleId);
}
