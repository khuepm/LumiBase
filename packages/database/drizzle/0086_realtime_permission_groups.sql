-- 0086_realtime_permission_groups — per-subscriber masking on realtime fan-out (#353).
--
-- One new site-scoped table; additive only, no backfill. A row records, for one
-- permission group (fingerprint of a principal's compiled read permissions) and
-- one collection, the row rule and field whitelist the realtime publisher
-- applies before a variant of an item event is delivered to that group. Rows
-- are written when a studio realtime ticket is issued and pruned once their
-- permission version is superseded or they have not been seen for 30 days.
--
-- Site-isolated: listed in rls-policies.sql — re-apply it after migrating.
--
-- Hand-written to the 0040-0043 convention (re-runnable).
-- Rollback:
--   DROP TABLE IF EXISTS lumibase_realtime_permission_groups;
CREATE TABLE IF NOT EXISTS "lumibase_realtime_permission_groups" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"group_key" text NOT NULL,
	"collection" text NOT NULL,
	"perm_version" integer NOT NULL,
	"rule" jsonb,
	"fields" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"last_seen_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_realtime_permission_groups" ADD CONSTRAINT "realtime_permission_groups_site_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "realtime_permission_groups_unique" ON "lumibase_realtime_permission_groups" USING btree ("site_id","group_key","collection","perm_version");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "realtime_permission_groups_collection_idx" ON "lumibase_realtime_permission_groups" USING btree ("site_id","collection","perm_version");
