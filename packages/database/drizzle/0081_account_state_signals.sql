-- 0081_account_state_signals — who suspended an account, and whether its
-- email address was proven (#1250, items 22 and 4).
--
-- lumibase_users.suspended_by: the source of the current suspension
-- (`admin`, `directory_sync`, `anomaly`). Set with `status = 'suspended'`,
-- cleared when the account is enabled again. A suspension is lifted only by
-- the source that made it, so a directory sync toggling `active` cannot lift
-- an administrator's ban. Existing suspended rows get `admin`: before this
-- column only an administrator (Studio, admin API) or a SCIM client could
-- suspend, and treating a ban as the administrator's is the safe side.
--
-- lumibase_users.email_verified_at: when the account proved it receives mail
-- at its address (verification link, accepted invite, completed reset, sign-in
-- link or code, a social provider asserting `email_verified`). NULL means not
-- proven, which is what existing rows read as: core kept no such record before.
-- A trigger clears it whenever the address changes (case-insensitively), on
-- every writer, including the previous app version during the rollout: a
-- proof is for one address.
--
-- The columns live on the account row next to `status` (an account is shared
-- by the sites of its identity pool); every write that sets them is confined to
-- an account of the writer's site and pool, as the status writes are.
--
-- A second trigger keeps suspended_by NULL on every row that is not
-- suspended. A writer that lifts a suspension without naming the column (the
-- previous app version, SCIM) would otherwise leave the old source behind, and
-- a later suspension that names none would read as that source's instead of
-- an administrator's.
--
-- Rolling upgrade: both columns are nullable with no default (catalogue-only
-- change). The previous app version never names them: a suspension it writes
-- has suspended_by NULL, which this version reads as `admin`.
--
-- Re-runnable (IF NOT EXISTS / duplicate_object guards).
-- Rollback:
--   DROP TRIGGER IF EXISTS lumibase_users_email_verified_reset ON lumibase_users;
--   DROP FUNCTION IF EXISTS lumibase_users_email_verified_reset();
--   DROP TRIGGER IF EXISTS lumibase_users_suspended_by_reset ON lumibase_users;
--   DROP FUNCTION IF EXISTS lumibase_users_suspended_by_reset();
--   ALTER TABLE lumibase_users DROP CONSTRAINT IF EXISTS users_suspended_by_check;
--   ALTER TABLE lumibase_users DROP COLUMN IF EXISTS suspended_by;
--   ALTER TABLE lumibase_users DROP COLUMN IF EXISTS email_verified_at;
ALTER TABLE "lumibase_users" ADD COLUMN IF NOT EXISTS "suspended_by" text;
--> statement-breakpoint
ALTER TABLE "lumibase_users" ADD COLUMN IF NOT EXISTS "email_verified_at" timestamp;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_users" ADD CONSTRAINT "users_suspended_by_check" CHECK ("suspended_by" IS NULL OR "suspended_by" IN ('admin', 'directory_sync', 'anomaly'));
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
UPDATE "lumibase_users" SET "suspended_by" = 'admin' WHERE "status" = 'suspended' AND "suspended_by" IS NULL;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lumibase_users_email_verified_reset() RETURNS trigger AS $$
BEGIN
  IF lower(NEW.email) IS DISTINCT FROM lower(OLD.email) THEN
    NEW.email_verified_at := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS lumibase_users_email_verified_reset ON "lumibase_users";
--> statement-breakpoint
CREATE TRIGGER lumibase_users_email_verified_reset
  BEFORE UPDATE OF email ON "lumibase_users"
  FOR EACH ROW EXECUTE FUNCTION lumibase_users_email_verified_reset();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lumibase_users_suspended_by_reset() RETURNS trigger AS $$
BEGIN
  IF NEW.status IS DISTINCT FROM 'suspended' THEN
    NEW.suspended_by := NULL;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
--> statement-breakpoint
DROP TRIGGER IF EXISTS lumibase_users_suspended_by_reset ON "lumibase_users";
--> statement-breakpoint
CREATE TRIGGER lumibase_users_suspended_by_reset
  BEFORE INSERT OR UPDATE OF status, suspended_by ON "lumibase_users"
  FOR EACH ROW EXECUTE FUNCTION lumibase_users_suspended_by_reset();
