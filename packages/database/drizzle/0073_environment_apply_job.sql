-- #853 follow-up: content apply (promote / merge) as a resumable lease + tick job.
-- Additive only: nullable / defaulted columns on an existing table (already under RLS).
ALTER TABLE "lumibase_environment_merge_runs" ADD COLUMN IF NOT EXISTS "job" jsonb;--> statement-breakpoint
ALTER TABLE "lumibase_environment_merge_runs" ADD COLUMN IF NOT EXISTS "cursor" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_environment_merge_runs" ADD COLUMN IF NOT EXISTS "lock_token" text;--> statement-breakpoint
ALTER TABLE "lumibase_environment_merge_runs" ADD COLUMN IF NOT EXISTS "lease_owner" text;--> statement-breakpoint
ALTER TABLE "lumibase_environment_merge_runs" ADD COLUMN IF NOT EXISTS "lease_until" timestamp;--> statement-breakpoint
ALTER TABLE "lumibase_environment_merge_runs" ADD COLUMN IF NOT EXISTS "in_flight" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "environment_merge_runs_job_idx" ON "lumibase_environment_merge_runs" USING btree ("status","lease_until") WHERE "lumibase_environment_merge_runs"."job" is not null;
