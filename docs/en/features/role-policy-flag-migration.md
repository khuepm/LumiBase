---
version: 4
lastUpdated: 2026-12-19T09:16:56.815Z
sourceLang: en
contentHash: 2ce2b28e818001e0
codeVerified: 2026-12-19T09:16:56.815Z
codeVerifiedHash: 2ce2b28e818001e0
codeVerifiedClaims: 14
---

# Role Flag to Policy Flag Migration

> Scope: how `admin_access` / `app_access` moved from roles to policies (#358), what the database keeps in step, and how to check and roll it back.

## 1. Current State

- Since migration `0086_role_flag_policies`, the permission evaluator reads `admin_access` and `app_access` from **active policies only** (`effectiveElevation` in `apps/cms/src/services/permission-service.ts`). It no longer ORs the role columns in.
- Every role that carries a flag has one flag-only **managed policy**: `lumibase_policies.managed_role_id` names its role, it holds exactly the role's two flag values, and it has no permission rows, no IP guard, no validity window and `enforce_tfa=false`.
- The role columns `roles.admin_access` / `roles.app_access` stay writable for one more minor. They are how you SET a role's flags (Studio toggles, `PATCH /api/v1/roles/:id`, seeds, imports); nothing in the evaluator decides access by reading them.
- Realm and audience screens (sign-in realm checks, identity pools, account deletion, marketplace, content-integrity digest) still read the role columns. They agree with the managed policy by construction; moving them is Phase E.

## 2. Goals

1. Preserve current admin/app access for every role/user/site: no principal gains access and none silently loses admin.
2. One place decides elevation: the policy.
3. Keep every writer correct, including ones that do not know about policies (manual SQL, an older app version during a rolling upgrade).
4. Keep rollback safe.

## 3. Migration Phases

### Phase A: compatibility window (done)

The evaluator read `role flags OR active policy flags`. Shipped through `2.5.x`.

### Phase B: materialize role flags (done, automatic)

Migration `0086` does it, no manual step:

- Trigger `lumibase_roles_flag_policy_sync` (AFTER INSERT OR UPDATE OF `admin_access`, `app_access`, `site_id`, `name` on `lumibase_roles`) keeps the managed policy in step on every write to a role: a role with a flag has its managed policy, attached through `role_policies` with priority 5, with the same values and no guard; a role with neither flag has none.
- Trigger `lumibase_policies_managed_heal` (AFTER UPDATE OR DELETE on `lumibase_policies`) restores a managed policy that some writer deleted or edited.
- The backfill at the end of the migration runs the sync trigger for every existing role.
- Policies created by the retired manual backfill (`legacy_role_flags_<key>_<role id>`) are adopted as the managed policy when still pristine (same flags, no guard, attached to that one role only, no permission rows). One an operator edited or re-used is left alone as an ordinary policy.
- Key of a new managed policy: `role_flags_<role id>`; name `Role flags: <role name>`. The public role never has one (`roles_public_least_privilege` pins its flags to false).

Exact flag values are copied; there is no `admin_access => app_access` inference, so API-only admin roles and app-only roles keep their behavior.

### Phase C: policy-first API and UI (done)

- `PATCH`/`DELETE /api/v1/policies/:id`, adding permission rows or users to it, attaching it to another role or an API key, and detaching it from its role all answer `409 ROLE_FLAG_POLICY_MANAGED`.
- Studio shows a managed policy read-only, with a link to its role; the role page lists it as "Managed" with no detach button and leaves it out of "Attach an existing policy".
- Access export (`lumibase.access@v1`) leaves managed policies out; import writes the role flags and lets the trigger create the policy. The conflict report and environment forks ignore them.

### Phase D: shadow verify (done)

Replaced by the trigger: the post-check below must return zero rows, and CI checks it.

### Phase E: drop legacy columns (planned)

Only after a clear release boundary:

- realm/audience readers read policies instead of the role columns
- Studio and the API set flags on policies directly
- the triggers and `managed_role_id` are removed
- production migration verification has passed

## 4. Idempotent SQL Strategy

> **Implementation:** `packages/database/drizzle/0086_role_flag_policies.sql`, tested by `packages/database/src/__tests__/role-flag-policies-migration.integration.test.ts` and `apps/cms/src/__tests__/upgrade-path.e2e.test.ts`. Check and repair: `packages/database/src/backfill/role-policies.ts`.

The migration is safe to re-run: `IF NOT EXISTS` / `duplicate_object` guards, `CREATE OR REPLACE`, and a backfill that changes no row on a second run. The backfill names the column to fire the trigger without changing the role:

```sql
UPDATE lumibase_roles SET admin_access = admin_access
WHERE admin_access OR app_access
   OR EXISTS (SELECT 1 FROM lumibase_policies p WHERE p.managed_role_id = lumibase_roles.id);
```

## 5. Verification Checklist

Post-check (run by `pnpm --filter @lumibase/database backfill:role-policies verify`):

```sql
SELECT r.id, r.site_id, r.name, r.admin_access, r.app_access
FROM lumibase_roles r
WHERE (
  (r.admin_access OR r.app_access)
  AND NOT EXISTS (
    SELECT 1 FROM lumibase_policies p
    WHERE p.managed_role_id = r.id AND p.site_id = r.site_id
      AND p.admin_access = r.admin_access AND p.app_access = r.app_access
      AND p.enforce_tfa = false AND p.ip_allow = '[]'::jsonb AND p.ip_deny = '[]'::jsonb
      AND p.valid_from IS NULL AND p.valid_until IS NULL
  )
) OR (
  NOT (r.admin_access OR r.app_access)
  AND EXISTS (SELECT 1 FROM lumibase_policies p WHERE p.managed_role_id = r.id)
);
```

Expected result: zero rows. A row means the triggers were bypassed (disabled, or rows restored by hand); `backfill:role-policies` without `verify` repairs it.

Behavior tests (in CI):

- Legacy admin role is still admin after migration.
- Legacy app-only role can still enter Studio; an API-only admin role still cannot.
- Role without app access still cannot enter Studio.
- An unflagged role, or a role whose key normalizes like an admin role's, gains nothing.
- Deleting or editing a managed policy by any path does not strip the role's access.

## 6. Rollback

The role columns were never changed, and the previous app version reads them, so rolling back the application needs nothing. To roll back the migration itself, run the SQL in the header of `0086_role_flag_policies.sql`:

```sql
DROP TRIGGER IF EXISTS lumibase_policies_managed_heal ON lumibase_policies;
DROP FUNCTION IF EXISTS lumibase_policies_managed_heal();
DROP TRIGGER IF EXISTS lumibase_roles_flag_policy_sync ON lumibase_roles;
DROP FUNCTION IF EXISTS lumibase_roles_flag_policy_sync();
DELETE FROM lumibase_policies WHERE managed_role_id IS NOT NULL;
DROP INDEX IF EXISTS policies_managed_role_unique;
ALTER TABLE lumibase_policies DROP COLUMN IF EXISTS managed_role_id;
```

Do not run the `DELETE` while the current app version is serving: it reads policies only, and the heal trigger is what keeps a deleted managed policy from taking a role's access with it.

## 7. Impact on Upcoming Features

- App access enforcement: Studio checks `effective.appAccess=true` from active policies. API keys are always blocked from Studio, even if an attached policy has `appAccess=true`.
- TFA enforcement: managed policies set `enforceTfa=false`, because role flags never carried that meaning. Put TFA on an ordinary policy attached to the role.
- IP/time guards: managed policies carry none; add guards through an ordinary policy.
- Role inheritance ([ADR-357](../architecture/decisions/adr-357-role-inheritance.md)): `adminAccess`/`appAccess` never inherit, so an ancestor's managed policy does not elevate a child role.
