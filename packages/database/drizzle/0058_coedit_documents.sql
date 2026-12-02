-- 0058_coedit_documents — field-scoped item co-editing (#854 CE2).
--
-- Additive only: two new tables and one nullable column; no backfill, nothing
-- existing altered. Re-runnable (IF NOT EXISTS / duplicate_object guards).
-- Site-isolated: re-apply packages/database/migrations/rls-policies.sql
-- afterwards (both tables are in its site_isolation list).
-- Rollback: DROP TABLE IF EXISTS lumibase_coedit_updates, lumibase_coedit_documents;
-- ALTER TABLE lumibase_revisions DROP COLUMN IF EXISTS contributors;
-- (open co-editing sessions lose edits made since their last checkpoint).
CREATE TABLE IF NOT EXISTS "lumibase_coedit_documents" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"collection_id" text NOT NULL,
	"item_id" text NOT NULL,
	"version_key" text DEFAULT '' NOT NULL,
	"field" text NOT NULL,
	"locale" text DEFAULT '' NOT NULL,
	"generation" integer DEFAULT 1 NOT NULL,
	"state" bytea NOT NULL,
	"projected_hash" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_coedit_updates" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"document_id" text NOT NULL,
	"generation" integer NOT NULL,
	"update_id" text NOT NULL,
	"update" bytea NOT NULL,
	"user_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "lumibase_revisions" ADD COLUMN IF NOT EXISTS "contributors" jsonb;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_coedit_documents" ADD CONSTRAINT "lumibase_coedit_documents_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_coedit_documents" ADD CONSTRAINT "lumibase_coedit_documents_collection_id_lumibase_collections_id_fk"
		FOREIGN KEY ("collection_id") REFERENCES "public"."lumibase_collections"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_coedit_documents" ADD CONSTRAINT "lumibase_coedit_documents_item_fk"
		FOREIGN KEY ("site_id","item_id") REFERENCES "public"."lumibase_items"("site_id","id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_coedit_updates" ADD CONSTRAINT "lumibase_coedit_updates_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_coedit_updates" ADD CONSTRAINT "lumibase_coedit_updates_document_id_lumibase_coedit_documents_id_fk"
		FOREIGN KEY ("document_id") REFERENCES "public"."lumibase_coedit_documents"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_coedit_updates" ADD CONSTRAINT "lumibase_coedit_updates_user_id_lumibase_users_id_fk"
		FOREIGN KEY ("user_id") REFERENCES "public"."lumibase_users"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "coedit_documents_doc_unique" ON "lumibase_coedit_documents" USING btree ("site_id","item_id","version_key","field","locale");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "coedit_updates_update_unique" ON "lumibase_coedit_updates" USING btree ("document_id","update_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "coedit_updates_pending_idx" ON "lumibase_coedit_updates" USING btree ("document_id","generation","created_at");
