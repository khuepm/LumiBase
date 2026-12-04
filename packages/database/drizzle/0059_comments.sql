-- 0059_comments — reader comments (epic #672 N09, #725).
--
-- Additive only: two new tables, no backfill, nothing existing altered.
-- Re-runnable (IF NOT EXISTS / duplicate_object guards). Site-isolated:
-- re-apply packages/database/migrations/rls-policies.sql afterwards (both
-- tables are in its site_isolation list).
-- Rollback: DROP TABLE IF EXISTS lumibase_comments, lumibase_comment_settings;
CREATE TABLE IF NOT EXISTS "lumibase_comment_settings" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"access" text DEFAULT 'members' NOT NULL,
	"moderation" text DEFAULT 'flagged' NOT NULL,
	"collections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"blocked_terms" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"max_links" integer DEFAULT 2 NOT NULL,
	"edit_window_minutes" integer DEFAULT 15 NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_comments" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"collection_id" text NOT NULL,
	"item_id" text NOT NULL,
	"parent_id" text,
	"member_id" text,
	"author_name" text NOT NULL,
	"body" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ip_hash" text,
	"moderated_by" text,
	"moderated_at" timestamp,
	"edited_at" timestamp,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_comment_settings" ADD CONSTRAINT "lumibase_comment_settings_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_comments" ADD CONSTRAINT "lumibase_comments_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_comments" ADD CONSTRAINT "lumibase_comments_collection_id_lumibase_collections_id_fk"
		FOREIGN KEY ("collection_id") REFERENCES "public"."lumibase_collections"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_comments" ADD CONSTRAINT "lumibase_comments_item_fk"
		FOREIGN KEY ("site_id","item_id") REFERENCES "public"."lumibase_items"("site_id","id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_comments" ADD CONSTRAINT "lumibase_comments_parent_id_lumibase_comments_id_fk"
		FOREIGN KEY ("parent_id") REFERENCES "public"."lumibase_comments"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_comments" ADD CONSTRAINT "lumibase_comments_member_id_lumibase_members_id_fk"
		FOREIGN KEY ("member_id") REFERENCES "public"."lumibase_members"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_comments" ADD CONSTRAINT "lumibase_comments_moderated_by_lumibase_users_id_fk"
		FOREIGN KEY ("moderated_by") REFERENCES "public"."lumibase_users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "comment_settings_site_unique" ON "lumibase_comment_settings" USING btree ("site_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comments_thread_idx" ON "lumibase_comments" USING btree ("site_id","collection_id","item_id","status","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comments_queue_idx" ON "lumibase_comments" USING btree ("site_id","status","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comments_member_idx" ON "lumibase_comments" USING btree ("member_id");
