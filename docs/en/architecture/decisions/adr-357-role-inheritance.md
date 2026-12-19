---
version: 1
lastUpdated: 2026-12-18T22:01:17.643Z
sourceLang: en
contentHash: b0a113172a053e2b
codeVerified: 2026-12-18T22:01:17.643Z
codeVerifiedHash: b0a113172a053e2b
codeVerifiedClaims: 8
---

# ADR-357: Role inheritance through `roles.parentId`

**Date:** 2026-12-19
**Status:** Accepted

## Context

`roles.parentId` has been in the schema since the first RBAC migration. The permission evaluator never read it, while `PresetService.roleChain()` did: view presets were inherited down the role tree and permissions were not. The documentation said so, but a column that looks like inheritance and only half behaves like it is a trap. An operator builds a role tree and assumes it works (#357).

Two outcomes were acceptable: implement inheritance in the evaluator, or drop the column. Dropping it would also remove preset inheritance, which is shipped and in use. So the column stays, and the evaluator now gives it one precise meaning.

## Decision

A role inherits from its ancestors. `PermissionService` resolves the chain when it compiles a bundle.

### What inherits

- **Permission rows.** A member of a role gets the permission rows of every policy attached to the role's ancestors, in addition to the role's own. Inheritance is **additive**: a child never loses a grant because of its parent, and a child cannot remove a parent's grant. The permission model has no deny rule, so there is nothing to override; rules on the same `(collection, action)` are OR-merged and field lists are unioned, exactly as for two policies on one role.
- **Restrictions.** An inherited policy keeps its own IP allow/deny lists and validity window: outside them it contributes nothing. `enforceTfa` on an inherited policy still requires a TFA-verified session. Inheriting can tighten a principal, never loosen it.
- **Order.** Policies merge farthest ancestor first, then nearer ancestors, then the principal's own policies by `priority`. For `presets` and `validation`, where a later policy overrides an earlier one, the role's own policy therefore wins over any ancestor's. `priority` is compared within one role, never across the tree.

### What does not inherit

- **`adminAccess` and `appAccess`**, from an ancestor's role column or from a policy attached to an ancestor. An inherited admin bypass is a privilege-escalation shape: setting one `parentId` would hand the bypass to every member of the child role. Elevation is attached to the role, user or API key directly. There is no opt-in for inherited elevation; attaching the policy directly is the opt-in.
- **Anything into the `public` role.** Anonymous requests resolve to it and every grant on it is screened at attach time (read only, no elevation flag). A parent would add grants that never passed that screen, so the public role never inherits. The public role may be a parent.
- **Downward.** A parent gains nothing from its children.
- **`$CURRENT_ROLES`.** The magic variable and `bundle.roles` list the roles a principal holds directly. Ancestors are reported separately in `bundle.inheritedRoles`.

Every screen that reads elevation flags (publishable API keys, the public role, share links, pooled end-user roles, Studio access) keeps working unchanged, because the flags it screens are the only ones that count.

### Failure modes are fail-closed

| Condition | Result |
|---|---|
| Cycle anywhere in the chain | The role inherits nothing |
| Chain deeper than 8 levels (`ROLE_INHERITANCE_MAX_DEPTH`) | The role inherits nothing |
| `parentId` names no role of the site (deleted role, or an id from another site; the column has no foreign key) | The chain ends there |
| Public role with a `parentId` | The role inherits nothing |

The role's own policies still apply in each case, and a refused chain is logged. The role graph is loaded per site, so a `parentId` that points at another site's role is never followed.

The same conditions are refused when a role is written: `POST /api/v1/roles` and `PATCH /api/v1/roles/:id` answer `400` with `ROLE_PARENT_SELF`, `ROLE_PARENT_NOT_FOUND`, `ROLE_PARENT_CYCLE`, `ROLE_PARENT_TOO_DEEP` or `ROLE_PARENT_PUBLIC`, and an access import manifest with such a tree fails validation. Deleting a role clears `parentId` on its children.

### Cache

Compiled bundles are keyed by a site-wide version pointer, and every role, policy and binding write already bumps it. A change to a parent, to a parent's policies or to a `parentId` therefore invalidates every bundle of the site in one write, including the bundles of principals who hold only a descendant. The cache key does not need to carry the resolved chain.

### Studio and API

`GET /api/v1/roles/:id` returns `inherited` (each ancestor with the policies it contributes) and `inheritance.status` (`ok`, `cycle`, `too_deep` or `public_role`). The role page shows them under "Inherits from", with a parent picker, and states that Admin access and App access are not inherited. `GET /api/v1/permissions/me` reports `inheritedRoles`, and each inherited policy and permission source carries `inheritedFrom`.

## Consequences

- An existing deployment that set `parentId` as grouping metadata now grants the ancestors' permission rows to members of the child role. Before upgrading, list roles with a parent and confirm the tree is intended:

  ```sql
  SELECT site_id, id, name, parent_id FROM lumibase_roles WHERE parent_id IS NOT NULL;
  ```

  No elevation flag is affected, and a fresh install has no parented role.
- A site whose roles have no parent pays no extra query. A principal holding a parented role costs two more queries per bundle compile (the site's role graph and the ancestors' policy bindings); compiled bundles are cached.
- Preset inheritance keeps its own walk in `PresetService.roleChain()`. It is not capped at 8 levels and follows a chain up to a cycle instead of refusing it, which is acceptable for a view preference and out of scope here.
- Abuse cases are covered in `apps/cms/src/services/__tests__/role-inheritance.db.integration.test.ts` (real PostgreSQL) and `role-inheritance.test.ts`.
