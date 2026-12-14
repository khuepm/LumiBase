-- 0078_user_metadata — per-site application metadata of a user.
--
-- public_metadata is readable by the user; private_metadata only by site admins
-- and the auth hooks. Additive only, no backfill: no row reads as two empty
-- objects. Site-isolated: listed in rls-policies.sql.
--
-- Re-runnable (IF NOT EXISTS / duplicate_object guards).
-- Rollback:
--   DROP TABLE IF EXISTS lumibase_user_metadata;
CREATE TABLE IF NOT EXISTS "lumibase_user_metadata" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"user_id" text NOT NULL,
	"public_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"private_metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_user_metadata" ADD CONSTRAINT "lumibase_user_metadata_site_id_lumibase_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_user_metadata" ADD CONSTRAINT "lumibase_user_metadata_user_id_lumibase_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."lumibase_users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_metadata_site_user_unique" ON "lumibase_user_metadata" USING btree ("site_id","user_id");
