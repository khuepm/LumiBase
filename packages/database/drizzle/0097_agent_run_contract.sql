-- Agent run contract (#1116): a dispatch key that makes submitting a goal
-- idempotent, and the columns behind agent-scoped API keys.
--
-- Every column is nullable with no default and nothing is backfilled: existing
-- keys, goals and runs keep NULL, which means "not agent-scoped". The previous
-- application version ignores these columns and keeps working on this schema.
-- Apply this migration BEFORE deploying the new application version: its queries
-- name the new columns.
--
-- Locks and duration. The migration runner applies every pending migration in
-- ONE transaction (packages/database/src/migration-runner.ts), so CREATE INDEX
-- CONCURRENTLY is not available and every lock is held until the batch commits:
--   - ADD COLUMN without a default changes only the catalog, but takes ACCESS
--     EXCLUSIVE on lumibase_api_keys, lumibase_agent_goals and
--     lumibase_agent_runs: requests using an API key and all agent-run traffic
--     wait until commit.
--   - The CHECK scans lumibase_api_keys, normally a small table.
--   - agent_runs_site_created_idx reads and sorts the WHOLE of
--     lumibase_agent_runs. This is the slow step on an instance with a long run
--     history. The two indexes on lumibase_agent_goals are partial and start
--     empty, but still scan that table once each.
-- With millions of runs, apply this in a maintenance window.
--
-- Rolling back the application needs no schema change. Do not drop the columns
-- while scoped keys exist: without agent_scope such a key is an ordinary site key.

ALTER TABLE "lumibase_api_keys" ADD COLUMN IF NOT EXISTS "agent_scope" text;
--> statement-breakpoint
-- Second layer under the route validation: a publishable key (`lbk_pub_`, meant
-- for browsers) or an organization key can never carry an agent scope.
DO $$ BEGIN
  ALTER TABLE "lumibase_api_keys" ADD CONSTRAINT "api_keys_agent_scope_shape" CHECK (
    "agent_scope" IS NULL
    OR ("scope" = 'site'
      AND "agent_scope" ~ '^[a-z][a-z0-9_-]{2,47}$'
      AND "prefix" NOT LIKE 'lbk\_pub\_%')
  );
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;
--> statement-breakpoint
ALTER TABLE "lumibase_agent_goals" ADD COLUMN IF NOT EXISTS "owner_agent" text;
--> statement-breakpoint
ALTER TABLE "lumibase_agent_goals" ADD COLUMN IF NOT EXISTS "dispatch_key" text;
--> statement-breakpoint
ALTER TABLE "lumibase_agent_runs" ADD COLUMN IF NOT EXISTS "principal_agent_scope" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_goals_site_owner_created_idx"
  ON "lumibase_agent_goals" ("site_id", "owner_agent", "created_at" DESC, "id" DESC)
  WHERE "owner_agent" IS NOT NULL;
--> statement-breakpoint
-- coalesce: goals without an owner share one namespace per site; '' is not a
-- valid agent scope, so that namespace is never a scoped key's.
CREATE UNIQUE INDEX IF NOT EXISTS "agent_goals_dispatch_key_unique"
  ON "lumibase_agent_goals" ("site_id", (coalesce("owner_agent", '')), "dispatch_key")
  WHERE "dispatch_key" IS NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "agent_runs_site_created_idx"
  ON "lumibase_agent_runs" ("site_id", "created_at" DESC, "id" DESC);
