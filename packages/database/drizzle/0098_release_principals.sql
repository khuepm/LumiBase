-- Content releases record who created and who scheduled them as a principal
-- reference, so an API key can be named and a scheduled publish runs with the
-- rights its scheduler holds at that moment.
--
-- Both columns are nullable with no default and nothing is backfilled: who
-- scheduled an existing release is not known, so the sweep of the new version
-- marks it failed with a reason instead of publishing it, and it can be
-- scheduled again. The previous application version ignores both columns and
-- keeps its own behaviour on this schema until its last replica is gone.
-- Apply this migration BEFORE deploying the new application version: its
-- queries name the new columns.
--
-- Locks: ADD COLUMN without a default changes only the catalog. It takes ACCESS
-- EXCLUSIVE on lumibase_releases until the migration batch commits.
ALTER TABLE "lumibase_releases" ADD COLUMN IF NOT EXISTS "created_by_principal" jsonb;--> statement-breakpoint
ALTER TABLE "lumibase_releases" ADD COLUMN IF NOT EXISTS "scheduled_by_principal" jsonb;
