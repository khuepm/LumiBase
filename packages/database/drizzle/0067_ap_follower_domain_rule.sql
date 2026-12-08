-- 0067_ap_follower_domain_rule — version the rule follower domains are
-- derived with (epic #672 N08 follow-up).
--
-- actor_domain is what the per-domain follower cap counts. 0062 backfilled
-- it with the full host and 0063/0064 recomputed it in SQL with the
-- two-label approximation; the CMS now derives it from the Public Suffix List
-- (tldts), which SQL cannot reproduce. So each row records the rule version it
-- was derived with, and the ActivityPub tick re-derives rows of an older (or
-- unknown) version in batches with the same code new followers use. Rows
-- start as null (unknown) and are re-derived on the next ticks of their site.
--
-- Additive. Re-runnable (IF NOT EXISTS). No new table, so rls-policies.sql is
-- unchanged (lumibase_ap_followers is already in its site_isolation list).
-- Rollback: DROP INDEX IF EXISTS "ap_followers_domain_rule_idx";
--   ALTER TABLE "lumibase_ap_followers" DROP COLUMN IF EXISTS "actor_domain_rule";
--   (re-derived domains are not undone; they are what the app writes)
ALTER TABLE "lumibase_ap_followers" ADD COLUMN IF NOT EXISTS "actor_domain_rule" integer;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ap_followers_domain_rule_idx" ON "lumibase_ap_followers" USING btree ("site_id","actor_domain_rule");
