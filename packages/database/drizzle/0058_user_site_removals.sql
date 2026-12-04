-- 0058_user_site_removals — removal record for site memberships (security fix).
--
-- External-JWT JIT provisioning upserted the (user, site) membership on every
-- login, so a member an admin (or SCIM) removed got the membership back on the
-- next request with a valid IdP token. Removal paths now write one row here per
-- (site_id, user_id); JIT never re-creates a membership that has one. Admin
-- paths that re-add the member write lumibase_user_sites directly.
--
-- Additive only, no backfill: memberships removed before this migration leave
-- no record (re-remove the member to make the removal stick).
-- Not in the site_isolation list of rls-policies.sql, like lumibase_user_sites:
-- it is read during authentication, before the request's site scope is set.
--
-- Hand-written to the 0040-0043 convention (re-runnable: IF NOT EXISTS /
-- duplicate_object guards). The drizzle snapshot chain stops at 0000, so
-- `drizzle-kit generate` re-emits every table since.
-- Rollback:
--   DROP TABLE IF EXISTS lumibase_user_site_removals;
CREATE TABLE IF NOT EXISTS "lumibase_user_site_removals" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"user_id" text NOT NULL,
	"removed_by" text,
	"removed_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_user_site_removals" ADD CONSTRAINT "lumibase_user_site_removals_site_id_lumibase_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_user_site_removals" ADD CONSTRAINT "lumibase_user_site_removals_user_id_lumibase_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."lumibase_users"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_site_removals_site_user_unique" ON "lumibase_user_site_removals" USING btree ("site_id","user_id");
