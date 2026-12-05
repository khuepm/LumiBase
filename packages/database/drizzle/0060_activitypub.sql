-- 0060_activitypub — ActivityPub publishing (epic #672 N08, #724).
--
-- Additive only: five new tables, no backfill. Re-runnable. Site-isolated:
-- re-apply packages/database/migrations/rls-policies.sql afterwards (all five
-- are in its site_isolation list; the delivery tick reads across sites on the
-- system connection, scoped by site_id).
-- Rollback: DROP TABLE IF EXISTS lumibase_ap_deliveries, lumibase_ap_activities,
--   lumibase_ap_objects, lumibase_ap_followers, lumibase_ap_settings;
CREATE TABLE IF NOT EXISTS "lumibase_ap_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"base_url" text,
	"handle" text DEFAULT 'blog' NOT NULL,
	"display_name" text,
	"summary" text,
	"icon_url" text,
	"collections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"public_key_pem" text,
	"private_key_sealed" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_ap_followers" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"actor_uri" text NOT NULL,
	"inbox_url" text NOT NULL,
	"shared_inbox_url" text,
	"handle" text,
	"follow_activity_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_ap_objects" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"collection" text NOT NULL,
	"item_id" text NOT NULL,
	"object_uri" text NOT NULL,
	"hash" text NOT NULL,
	"published_at" timestamp NOT NULL,
	"updated_at" timestamp NOT NULL,
	"deleted_at" timestamp
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_ap_activities" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"type" text NOT NULL,
	"activity" jsonb NOT NULL,
	"public" boolean DEFAULT true NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_ap_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"activity_id" text NOT NULL,
	"inbox_url" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp DEFAULT now() NOT NULL,
	"last_error" text,
	"delivered_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_ap_settings" ADD CONSTRAINT "lumibase_ap_settings_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_ap_followers" ADD CONSTRAINT "lumibase_ap_followers_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_ap_objects" ADD CONSTRAINT "lumibase_ap_objects_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_ap_activities" ADD CONSTRAINT "lumibase_ap_activities_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_ap_deliveries" ADD CONSTRAINT "lumibase_ap_deliveries_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_ap_deliveries" ADD CONSTRAINT "lumibase_ap_deliveries_activity_id_lumibase_ap_activities_id_fk"
		FOREIGN KEY ("activity_id") REFERENCES "public"."lumibase_ap_activities"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ap_settings_site_unique" ON "lumibase_ap_settings" USING btree ("site_id");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ap_followers_actor_unique" ON "lumibase_ap_followers" USING btree ("site_id","actor_uri");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ap_objects_item_unique" ON "lumibase_ap_objects" USING btree ("site_id","collection","item_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ap_activities_outbox_idx" ON "lumibase_ap_activities" USING btree ("site_id","public","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ap_deliveries_due_idx" ON "lumibase_ap_deliveries" USING btree ("status","next_attempt_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "ap_deliveries_inbox_unique" ON "lumibase_ap_deliveries" USING btree ("activity_id","inbox_url");
