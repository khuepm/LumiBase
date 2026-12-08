-- 0064_ap_follower_history — follower pruning made conservative, and the
-- deferred inbox queue (PR #1103 security hardening, review round 4; epic
-- #672 N08). A new migration rather than an edit of 0063, because 0063 is
-- already pushed and may be applied on preview or developer databases.
--
-- Additive. Re-runnable. Site-isolated: re-apply
-- packages/database/migrations/rls-policies.sql afterwards
-- (lumibase_ap_inbox_pending is in its site_isolation list).
--   last_failure_at      when the failure streak last grew; pruning needs the
--                        failures themselves spread over days, still recent
--   indexes              (site_id, inbox_url), (site_id, shared_inbox_url) for
--                        the per-delivery follower bookkeeping
--   last_delivered_at    backfilled from lumibase_ap_deliveries (latest
--                        delivered_at to the follower's inbox or shared inbox),
--                        so followers from before 0063 are not "never delivered"
--   actor_domain         rows written before the app stored it get the same
--                        rule as new rows (last two host labels, three under a
--                        common second-level label of a two-letter TLD), not
--                        the full host 0063 backfilled — which let legacy rows
--                        on 3+-label hosts escape the per-domain count
--   lumibase_ap_inbox_pending
--                        Undo / Delete from followers deferred while a fetch
--                        budget was spent; verified and applied by the tick
-- Rollback: DROP TABLE IF EXISTS "lumibase_ap_inbox_pending";
--   DROP INDEX IF EXISTS "ap_followers_inbox_idx"; DROP INDEX IF EXISTS "ap_followers_shared_inbox_idx";
--   ALTER TABLE "lumibase_ap_followers" DROP COLUMN IF EXISTS "last_failure_at";
--   (the two backfills are not undone; they only fill values the app would write)
ALTER TABLE "lumibase_ap_followers" ADD COLUMN IF NOT EXISTS "last_failure_at" timestamp;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ap_followers_inbox_idx" ON "lumibase_ap_followers" USING btree ("site_id","inbox_url");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ap_followers_shared_inbox_idx" ON "lumibase_ap_followers" USING btree ("site_id","shared_inbox_url");--> statement-breakpoint
UPDATE "lumibase_ap_followers" f SET "last_delivered_at" = d.last
FROM (
  SELECT fo.id, max(dl.delivered_at) AS last
  FROM "lumibase_ap_followers" fo
  JOIN "lumibase_ap_deliveries" dl
    ON dl.site_id = fo.site_id AND dl.status = 'delivered'
   AND (dl.inbox_url = fo.inbox_url OR dl.inbox_url = fo.shared_inbox_url)
  WHERE fo.last_delivered_at IS NULL
  GROUP BY fo.id
) d
WHERE f.id = d.id AND f.last_delivered_at IS NULL AND d.last IS NOT NULL;--> statement-breakpoint
UPDATE "lumibase_ap_followers" f SET "actor_domain" = CASE
    WHEN n <= 2 THEN host
    WHEN length(labels[n]) = 2 AND labels[n - 1] IN ('co','com','net','org','gov','edu','ac','or','ne','go','gob','mil','nic')
      THEN labels[n - 2] || '.' || labels[n - 1] || '.' || labels[n]
    ELSE labels[n - 1] || '.' || labels[n]
  END
FROM (
  SELECT id, host, string_to_array(host, '.') AS labels, array_length(string_to_array(host, '.'), 1) AS n
  FROM (SELECT id, lower(substring(actor_uri from '^https://([^/:?#]+)')) AS host FROM "lumibase_ap_followers" WHERE key_id IS NULL) h
  WHERE host IS NOT NULL
) x
WHERE f.id = x.id;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_ap_inbox_pending" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"actor_uri" text NOT NULL,
	"body" text NOT NULL,
	"headers" jsonb NOT NULL,
	"path" text NOT NULL,
	"received_at" timestamp NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
  ALTER TABLE "lumibase_ap_inbox_pending" ADD CONSTRAINT "lumibase_ap_inbox_pending_site_id_lumibase_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ap_inbox_pending_actor_unique" ON "lumibase_ap_inbox_pending" USING btree ("site_id","actor_uri");
