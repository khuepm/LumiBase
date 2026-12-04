-- 0062_ap_follower_state — follower bookkeeping for the ActivityPub abuse
-- bounds (PR #1103 security hardening, review round 3; epic #672 N08).
--
-- Additive only. Re-runnable.
--   actor_domain      domain counted for the per-domain follower cap, written
--                     once at Follow time (indexed with site_id); legacy rows
--                     are backfilled with their host, a stricter approximation
--   key_id            key id the Follow was signed with; only requests signed
--                     with it draw on the "known follower" fetch budgets
--   last_delivered_at / failure_streak / first_failure_at
--                     delivery history that decides pruning, kept on the row so
--                     it survives the 30-day retention of ap_deliveries
-- Rollback: DROP INDEX IF EXISTS "ap_followers_domain_idx";
--   ALTER TABLE "lumibase_ap_followers" DROP COLUMN IF EXISTS "actor_domain",
--   DROP COLUMN IF EXISTS "key_id", DROP COLUMN IF EXISTS "last_delivered_at",
--   DROP COLUMN IF EXISTS "failure_streak", DROP COLUMN IF EXISTS "first_failure_at";
ALTER TABLE "lumibase_ap_followers" ADD COLUMN IF NOT EXISTS "actor_domain" text;--> statement-breakpoint
ALTER TABLE "lumibase_ap_followers" ADD COLUMN IF NOT EXISTS "key_id" text;--> statement-breakpoint
ALTER TABLE "lumibase_ap_followers" ADD COLUMN IF NOT EXISTS "last_delivered_at" timestamp;--> statement-breakpoint
ALTER TABLE "lumibase_ap_followers" ADD COLUMN IF NOT EXISTS "failure_streak" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_ap_followers" ADD COLUMN IF NOT EXISTS "first_failure_at" timestamp;--> statement-breakpoint
UPDATE "lumibase_ap_followers" SET "actor_domain" = lower(substring("actor_uri" from '^https://([^/:?#]+)')) WHERE "actor_domain" IS NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ap_followers_domain_idx" ON "lumibase_ap_followers" USING btree ("site_id","actor_domain");
