-- 0066_ap_follower_cap_settings — per-site follower caps for ActivityPub and
-- a record of refusals for admins (epic #672 N08 follow-up).
--
-- The per-domain follower cap was a deployment-wide environment value, which
-- blocks a site whose readers are mostly on one large instance
-- (mastodon.social) or on a shared-hosting suffix the Public Suffix List does
-- not carry (*.masto.host, *.wordpress.com), and a refused Follow was visible
-- only to the remote server (429). A site admin can now set the cap for the
-- site and exempt domains from it; refusals are counted on the settings row.
--   max_followers_per_domain   null = deployment default, 0 = no cap
--   uncapped_follower_domains  domains exempt from the per-domain cap
--   follower_limit_*           refusals since the caps last changed, and the latest
--
-- Additive. Re-runnable (IF NOT EXISTS). No new table, so rls-policies.sql is
-- unchanged (lumibase_ap_settings is already in its site_isolation list).
-- Rollback: ALTER TABLE "lumibase_ap_settings" DROP COLUMN IF EXISTS "max_followers_per_domain",
--   DROP COLUMN IF EXISTS "uncapped_follower_domains", DROP COLUMN IF EXISTS "follower_limit_refusals",
--   DROP COLUMN IF EXISTS "follower_limit_last_at", DROP COLUMN IF EXISTS "follower_limit_last_domain",
--   DROP COLUMN IF EXISTS "follower_limit_last_scope";
ALTER TABLE "lumibase_ap_settings" ADD COLUMN IF NOT EXISTS "max_followers_per_domain" integer;--> statement-breakpoint
ALTER TABLE "lumibase_ap_settings" ADD COLUMN IF NOT EXISTS "uncapped_follower_domains" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_ap_settings" ADD COLUMN IF NOT EXISTS "follower_limit_refusals" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_ap_settings" ADD COLUMN IF NOT EXISTS "follower_limit_last_at" timestamp;--> statement-breakpoint
ALTER TABLE "lumibase_ap_settings" ADD COLUMN IF NOT EXISTS "follower_limit_last_domain" text;--> statement-breakpoint
ALTER TABLE "lumibase_ap_settings" ADD COLUMN IF NOT EXISTS "follower_limit_last_scope" text;
