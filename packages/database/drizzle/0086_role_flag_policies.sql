-- 0086_role_flag_policies — policies become the one source of the elevation
-- flags (`admin_access`, `app_access`); the role columns stay writable (#358).
--
-- Until now the permission evaluator granted admin / Studio access when EITHER
-- the role column OR an active policy carried the flag, so every screen had to
-- check two places. From this migration on the evaluator reads policies only.
-- For that to change nobody's access, every role that carries a flag gets one
-- flag-only "managed" policy holding exactly the same two values:
--
--   * lumibase_policies.managed_role_id (nullable, FK roles ON DELETE CASCADE,
--     unique when set) marks that policy and names its role.
--   * Trigger lumibase_roles_flag_policy_sync keeps it in step on EVERY writer
--     of lumibase_roles (routes, seeds, imports, forks, manual SQL, and the
--     previous app version during a rolling upgrade): a role with a flag has
--     its managed policy, attached to it, with the same values and no guard; a
--     role with neither flag has none.
--   * Trigger lumibase_policies_managed_heal restores a managed policy that
--     some writer deleted or edited, from its role.
--   * The backfill at the end runs the sync trigger for every existing role.
--
-- No principal gains access: a managed policy carries what its role column
-- already granted, is attached to that role only, and has no permission rows.
-- No principal loses access: every flagged role gets one, with no IP guard, no
-- validity window and no TFA requirement, so it is active for every request.
--
-- Policies created by the manual `backfill:role-policies` script
-- (`legacy_role_flags_<key>_<role id>`) are adopted as the managed policy when
-- they are still pristine: same flag values as the role, no guard, no TFA, no
-- permission rows, attached to that one role and to nothing else. One that an
-- operator has edited or re-used is left alone as an ordinary policy (it keeps
-- granting exactly what it granted) and the role gets a fresh managed policy.
--
-- The public role is pinned to both flags false by roles_public_least_privilege,
-- so it never has a managed policy.
--
-- Rolling upgrade: the previous app version reads `role column OR policy`; with
-- the managed policy present both halves agree. Additive.
--
-- Re-runnable: IF NOT EXISTS / duplicate_object guards, CREATE OR REPLACE, and
-- the backfill converges (a second run changes no row).
--
-- Does NOT fail on existing data: the unique index is on a new column.
--
-- Rollback (the role columns were never changed, and the previous app version
-- reads them):
--   DROP TRIGGER IF EXISTS lumibase_policies_managed_heal ON lumibase_policies;
--   DROP FUNCTION IF EXISTS lumibase_policies_managed_heal();
--   DROP TRIGGER IF EXISTS lumibase_roles_flag_policy_sync ON lumibase_roles;
--   DROP FUNCTION IF EXISTS lumibase_roles_flag_policy_sync();
--   DELETE FROM lumibase_policies WHERE managed_role_id IS NOT NULL;
--   DROP INDEX IF EXISTS policies_managed_role_unique;
--   ALTER TABLE lumibase_policies DROP COLUMN IF EXISTS managed_role_id;
ALTER TABLE "lumibase_policies" ADD COLUMN IF NOT EXISTS "managed_role_id" text;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_policies" ADD CONSTRAINT "lumibase_policies_managed_role_id_lumibase_roles_id_fk" FOREIGN KEY ("managed_role_id") REFERENCES "lumibase_roles"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "policies_managed_role_unique" ON "lumibase_policies" USING btree ("managed_role_id") WHERE "managed_role_id" is not null;
--> statement-breakpoint
-- Adopt pristine policies of the manual backfill.
UPDATE "lumibase_policies" p
SET "managed_role_id" = r."id"
FROM "lumibase_roles" r
WHERE p."managed_role_id" IS NULL
  AND p."site_id" = r."site_id"
  AND p."key" LIKE 'legacy\_role\_flags\_%' ESCAPE '\'
  AND right(p."key", length(r."id") + 1) = '_' || r."id"
  AND p."admin_access" = r."admin_access"
  AND p."app_access" = r."app_access"
  AND (r."admin_access" OR r."app_access")
  AND p."enforce_tfa" = false
  AND p."ip_allow" = '[]'::jsonb
  AND p."ip_deny" = '[]'::jsonb
  AND p."valid_from" IS NULL
  AND p."valid_until" IS NULL
  AND p."rules" = '{}'::jsonb
  AND EXISTS (SELECT 1 FROM "lumibase_role_policies" rp WHERE rp."policy_id" = p."id" AND rp."role_id" = r."id")
  AND NOT EXISTS (SELECT 1 FROM "lumibase_role_policies" rp WHERE rp."policy_id" = p."id" AND rp."role_id" <> r."id")
  AND NOT EXISTS (SELECT 1 FROM "lumibase_user_policies" up WHERE up."policy_id" = p."id")
  AND NOT EXISTS (SELECT 1 FROM "lumibase_api_key_policies" ap WHERE ap."policy_id" = p."id")
  AND NOT EXISTS (SELECT 1 FROM "lumibase_permissions" pm WHERE pm."policy_id" = p."id")
  AND NOT EXISTS (SELECT 1 FROM "lumibase_policies" other WHERE other."managed_role_id" = r."id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lumibase_roles_flag_policy_sync() RETURNS trigger AS $$
DECLARE
  managed_id text;
  policy_key text;
BEGIN
  IF NEW.admin_access OR NEW.app_access THEN
    UPDATE lumibase_policies
    SET admin_access = NEW.admin_access,
        app_access = NEW.app_access,
        site_id = NEW.site_id,
        name = CASE WHEN key LIKE 'role\_flags\_%' ESCAPE '\' THEN 'Role flags: ' || NEW.name ELSE name END,
        enforce_tfa = false,
        ip_allow = '[]'::jsonb,
        ip_deny = '[]'::jsonb,
        valid_from = NULL,
        valid_until = NULL,
        rules = '{}'::jsonb
    WHERE managed_role_id = NEW.id
    RETURNING id INTO managed_id;

    IF managed_id IS NULL THEN
      managed_id := substr(replace(gen_random_uuid()::text, '-', ''), 1, 21);
      policy_key := 'role_flags_' || NEW.id;
      -- The key is only a readable label. If an ordinary policy already holds
      -- it (an un-marked or imported copy), that policy is left alone: adopting
      -- it would hand this role's flags to whatever else it is attached to.
      IF EXISTS (SELECT 1 FROM lumibase_policies p WHERE p.site_id = NEW.site_id AND p.key = policy_key) THEN
        policy_key := policy_key || '_' || managed_id;
      END IF;
      INSERT INTO lumibase_policies (
        id, site_id, key, name, icon, description,
        admin_access, app_access, enforce_tfa, ip_allow, ip_deny, rules, managed_role_id
      ) VALUES (
        managed_id,
        NEW.site_id,
        policy_key,
        'Role flags: ' || NEW.name,
        'shield',
        'Carries the Admin access / App access flags of this role. Managed: change the flags on the role.',
        NEW.admin_access, NEW.app_access, false, '[]'::jsonb, '[]'::jsonb, '{}'::jsonb, NEW.id
      );
    END IF;

    INSERT INTO lumibase_role_policies (role_id, policy_id, priority)
    VALUES (NEW.id, managed_id, 5)
    ON CONFLICT DO NOTHING;
  ELSE
    DELETE FROM lumibase_policies WHERE managed_role_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS lumibase_roles_flag_policy_sync ON "lumibase_roles";
--> statement-breakpoint
CREATE TRIGGER lumibase_roles_flag_policy_sync
  AFTER INSERT OR UPDATE OF admin_access, app_access, site_id, name ON "lumibase_roles"
  FOR EACH ROW EXECUTE FUNCTION lumibase_roles_flag_policy_sync();
--> statement-breakpoint
-- Self-heal: a managed policy that is deleted or edited by a writer that does
-- not know about it (an import, an agent skill, manual SQL, the previous app
-- version) is restored from its role, so a flagged role can never be left
-- without its policy. Never blocks: when the role is gone, carries no flag any
-- more, or the whole site is being deleted (the site row is already invisible
-- to a cascaded delete), there is nothing to restore.
CREATE OR REPLACE FUNCTION lumibase_policies_managed_heal() RETURNS trigger AS $$
DECLARE
  target text := OLD.managed_role_id;
  drifted boolean;
BEGIN
  IF target IS NULL THEN
    RETURN NULL;
  END IF;
  SELECT (
    TG_OP = 'DELETE'
    OR NEW.managed_role_id IS DISTINCT FROM target
    OR NEW.admin_access IS DISTINCT FROM r.admin_access
    OR NEW.app_access IS DISTINCT FROM r.app_access
    OR NEW.site_id IS DISTINCT FROM r.site_id
    OR NEW.enforce_tfa
    OR NEW.ip_allow <> '[]'::jsonb
    OR NEW.ip_deny <> '[]'::jsonb
    OR NEW.valid_from IS NOT NULL
    OR NEW.valid_until IS NOT NULL
    OR NEW.rules <> '{}'::jsonb
  )
  INTO drifted
  FROM lumibase_roles r
  WHERE r.id = target
    AND (r.admin_access OR r.app_access)
    AND EXISTS (SELECT 1 FROM lumibase_sites s WHERE s.id = r.site_id);
  IF drifted THEN
    UPDATE lumibase_roles SET admin_access = admin_access WHERE id = target;
  END IF;
  RETURN NULL;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS lumibase_policies_managed_heal ON "lumibase_policies";
--> statement-breakpoint
CREATE TRIGGER lumibase_policies_managed_heal
  AFTER UPDATE OR DELETE ON "lumibase_policies"
  FOR EACH ROW EXECUTE FUNCTION lumibase_policies_managed_heal();
--> statement-breakpoint
-- Backfill: run the trigger for every role that carries a flag (and for any
-- role whose managed policy no longer matches). Naming the column in SET fires
-- the trigger without changing the row.
UPDATE "lumibase_roles" SET "admin_access" = "admin_access"
WHERE "admin_access" OR "app_access"
   OR EXISTS (SELECT 1 FROM "lumibase_policies" p WHERE p."managed_role_id" = "lumibase_roles"."id");
