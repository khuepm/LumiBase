-- 0059_marketplace_version_lifecycle — yank / unpublish / deprecate (#646, epic #643 M03).
--
-- Additive, nullable, no backfill, re-runnable (IF NOT EXISTS). Rows keep their
-- `published_at` when yanked or unpublished, so the partial unique index from
-- 0058 keeps blocking any re-use of a (slug, version) pair and slug ownership
-- stays derivable. The extensions RLS policy is unchanged.
--
-- Rollback: ALTER TABLE "lumibase_extensions" DROP COLUMN IF EXISTS "yanked_at",
--   DROP COLUMN IF EXISTS "yanked_reason", DROP COLUMN IF EXISTS "unpublished_at",
--   DROP COLUMN IF EXISTS "deprecated";
ALTER TABLE "lumibase_extensions" ADD COLUMN IF NOT EXISTS "yanked_at" timestamp;
--> statement-breakpoint
ALTER TABLE "lumibase_extensions" ADD COLUMN IF NOT EXISTS "yanked_reason" text;
--> statement-breakpoint
ALTER TABLE "lumibase_extensions" ADD COLUMN IF NOT EXISTS "unpublished_at" timestamp;
--> statement-breakpoint
ALTER TABLE "lumibase_extensions" ADD COLUMN IF NOT EXISTS "deprecated" jsonb;
