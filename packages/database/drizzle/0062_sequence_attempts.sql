-- 0062_sequence_attempts — bound retries of a failing sequence step (PR #1103
-- security hardening, epic #672 N04).
--
-- Additive only: one column with a default, no backfill. Re-runnable.
-- `attempts` counts consecutive failed sends of the enrolment's current step;
-- the sequence tick stops the enrolment (`stopped_reason = 'send_failed'`)
-- once it reaches the cap, and resets it when a step is sent.
-- Rollback: ALTER TABLE "lumibase_sequence_enrollments" DROP COLUMN IF EXISTS "attempts";
ALTER TABLE "lumibase_sequence_enrollments" ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0 NOT NULL;
