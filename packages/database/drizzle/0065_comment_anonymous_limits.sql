-- 0065_comment_anonymous_limits — per-site bounds on anonymous comments
-- (epic #672 N09 follow-up). The limits were constants in the CMS; a site
-- admin now sets them in the comment settings. Defaults equal the old
-- constants, so existing sites behave as before.
--
-- Additive. Re-runnable (IF NOT EXISTS). No new table, so rls-policies.sql is
-- unchanged (lumibase_comment_settings is already in its site_isolation list).
-- Rollback: ALTER TABLE "lumibase_comment_settings"
--   DROP COLUMN IF EXISTS "anonymous_per_item_hourly",
--   DROP COLUMN IF EXISTS "anonymous_per_site_hourly",
--   DROP COLUMN IF EXISTS "anonymous_pending_cap";
ALTER TABLE "lumibase_comment_settings" ADD COLUMN IF NOT EXISTS "anonymous_per_item_hourly" integer DEFAULT 20 NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_comment_settings" ADD COLUMN IF NOT EXISTS "anonymous_per_site_hourly" integer DEFAULT 200 NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_comment_settings" ADD COLUMN IF NOT EXISTS "anonymous_pending_cap" integer DEFAULT 1000 NOT NULL;
