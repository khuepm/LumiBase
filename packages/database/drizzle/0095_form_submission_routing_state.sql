-- 0095_form_submission_routing_state — what a retry of the routing must not repeat
-- (epic #870): the recipients a notification has reached, the tries of the
-- event and the flows, and whether the Change Feed event is written. The state
-- lives on the submission row, read after write, instead of a cache.
--
-- The journal must be contiguous, so this is the next number on this branch;
-- it is renumbered together with 0094_forms when the branch meets `main`.
-- Additive, with defaults; no backfill. Rollback:
--   ALTER TABLE "lumibase_form_submissions"
--     DROP COLUMN IF EXISTS "notified_recipients",
--     DROP COLUMN IF EXISTS "dispatch_attempts",
--     DROP COLUMN IF EXISTS "feed_written_at";

ALTER TABLE "lumibase_form_submissions" ADD COLUMN IF NOT EXISTS "notified_recipients" text[] DEFAULT '{}'::text[] NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_form_submissions" ADD COLUMN IF NOT EXISTS "dispatch_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_form_submissions" ADD COLUMN IF NOT EXISTS "feed_written_at" timestamp with time zone;
