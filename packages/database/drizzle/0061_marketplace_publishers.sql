-- 0061_marketplace_publishers — publisher self-service (#649, epic #643 M06):
-- publisher accounts + members, namespace claims, explicit slug ownership, and
-- self-registered signing PUBLIC keys (private keys are never stored).
--
-- The marketplace catalog is instance-global (catalog rows have site_id NULL),
-- so these tables are global and carry no site_id; access is decided by
-- lumibase_publisher_members. No RLS policy is added (same as
-- lumibase_publisher_keys and lumibase_extension_votes).
--
-- Additive, no backfill, re-runnable (IF NOT EXISTS). Existing operator-seeded
-- keys keep publisher_id NULL and the pre-#649 ownership rules.
--
-- Rollback: ALTER TABLE "lumibase_publisher_keys" DROP COLUMN IF EXISTS "publisher_id",
--   DROP COLUMN IF EXISTS "created_by", DROP COLUMN IF EXISTS "revoked_at",
--   DROP COLUMN IF EXISTS "revoked_reason";
--   DROP TABLE IF EXISTS "lumibase_marketplace_slugs", "lumibase_publisher_namespaces",
--   "lumibase_publisher_members", "lumibase_publishers";
CREATE TABLE IF NOT EXISTS "lumibase_publishers" (
	"id" text PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"website" text,
	"created_by" text REFERENCES "lumibase_users"("id") ON DELETE SET NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_publisher_members" (
	"id" text PRIMARY KEY NOT NULL,
	"publisher_id" text NOT NULL REFERENCES "lumibase_publishers"("id") ON DELETE CASCADE,
	"user_id" text NOT NULL REFERENCES "lumibase_users"("id") ON DELETE CASCADE,
	"role" text DEFAULT 'member' NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "publisher_members_publisher_user_unique" ON "lumibase_publisher_members" USING btree ("publisher_id","user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publisher_members_user_idx" ON "lumibase_publisher_members" USING btree ("user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_publisher_namespaces" (
	"id" text PRIMARY KEY NOT NULL,
	"publisher_id" text NOT NULL REFERENCES "lumibase_publishers"("id") ON DELETE CASCADE,
	"namespace" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"similar_to" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"claimed_by" text REFERENCES "lumibase_users"("id") ON DELETE SET NULL,
	"verified_at" timestamp,
	"verified_by" text REFERENCES "lumibase_users"("id") ON DELETE SET NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "publisher_namespaces_namespace_unique" ON "lumibase_publisher_namespaces" USING btree ("namespace");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publisher_namespaces_publisher_idx" ON "lumibase_publisher_namespaces" USING btree ("publisher_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_marketplace_slugs" (
	"id" text PRIMARY KEY NOT NULL,
	"slug" text NOT NULL,
	"publisher_id" text NOT NULL REFERENCES "lumibase_publishers"("id") ON DELETE RESTRICT,
	"namespace_id" text REFERENCES "lumibase_publisher_namespaces"("id") ON DELETE SET NULL,
	"claimed_by" text REFERENCES "lumibase_users"("id") ON DELETE SET NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "marketplace_slugs_slug_unique" ON "lumibase_marketplace_slugs" USING btree ("slug");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "marketplace_slugs_publisher_idx" ON "lumibase_marketplace_slugs" USING btree ("publisher_id");
--> statement-breakpoint
ALTER TABLE "lumibase_publisher_keys" ADD COLUMN IF NOT EXISTS "publisher_id" text REFERENCES "lumibase_publishers"("id") ON DELETE RESTRICT;
--> statement-breakpoint
ALTER TABLE "lumibase_publisher_keys" ADD COLUMN IF NOT EXISTS "created_by" text REFERENCES "lumibase_users"("id") ON DELETE SET NULL;
--> statement-breakpoint
ALTER TABLE "lumibase_publisher_keys" ADD COLUMN IF NOT EXISTS "revoked_at" timestamp;
--> statement-breakpoint
ALTER TABLE "lumibase_publisher_keys" ADD COLUMN IF NOT EXISTS "revoked_reason" text;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "publisher_keys_publisher_idx" ON "lumibase_publisher_keys" USING btree ("publisher_id");
