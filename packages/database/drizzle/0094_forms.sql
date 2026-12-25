-- 0094_forms — form definitions, consent versions and submissions (epic #870,
-- ADR-870).
--
-- Additive: three new tables, no existing table is altered, no backfill. Safe
-- during a rolling upgrade (the previous version does not read them).
-- Re-runnable (IF NOT EXISTS / duplicate_object guards).
--
-- All three are site-scoped and listed in migrations/rls-policies.sql: re-apply
-- that file after this migration when LUMIBASE_DB_RLS=enforce.
--
-- Rollback (drops every form and submission):
--   DROP TABLE IF EXISTS "lumibase_form_submissions";
--   ALTER TABLE "lumibase_form_definitions" DROP CONSTRAINT IF EXISTS "lumibase_form_definitions_consent_version_fk";
--   DROP TABLE IF EXISTS "lumibase_form_consent_versions";
--   DROP TABLE IF EXISTS "lumibase_form_definitions";
CREATE TABLE IF NOT EXISTS "lumibase_form_definitions" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL REFERENCES "lumibase_sites"("id") ON DELETE cascade,
	"key" text NOT NULL,
	"name" text NOT NULL,
	"status" text DEFAULT 'draft' NOT NULL,
	"fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"consent_version_id" text,
	"created_by" text REFERENCES "lumibase_users"("id") ON DELETE set null,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_form_consent_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL REFERENCES "lumibase_sites"("id") ON DELETE cascade,
	"form_id" text NOT NULL REFERENCES "lumibase_form_definitions"("id") ON DELETE cascade,
	"version" integer NOT NULL,
	"text" text NOT NULL,
	"url" text,
	"required" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_form_definitions" ADD CONSTRAINT "lumibase_form_definitions_consent_version_fk"
  FOREIGN KEY ("consent_version_id") REFERENCES "lumibase_form_consent_versions"("id") ON DELETE set null;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_form_submissions" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL REFERENCES "lumibase_sites"("id") ON DELETE cascade,
	"form_id" text NOT NULL REFERENCES "lumibase_form_definitions"("id") ON DELETE cascade,
	"status" text DEFAULT 'received' NOT NULL,
	"data" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"sensitive_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"dek_wrapped" text,
	"subject_hashes" text[] DEFAULT '{}'::text[] NOT NULL,
	"consent_version_id" text REFERENCES "lumibase_form_consent_versions"("id"),
	"consent_accepted" boolean,
	"flags" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"ip_hash" text,
	"user_agent_hash" text,
	"idempotency_key" text,
	"dispatched_at" timestamp with time zone,
	"notify_status" text DEFAULT 'none' NOT NULL,
	"notify_attempts" integer DEFAULT 0 NOT NULL,
	"notify_error" text,
	"route_after" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "form_definitions_site_key_unique" ON "lumibase_form_definitions" ("site_id","key");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "form_consent_versions_unique" ON "lumibase_form_consent_versions" ("form_id","version");--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "form_submissions_idempotency_unique" ON "lumibase_form_submissions" ("form_id","idempotency_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "form_submissions_inbox_idx" ON "lumibase_form_submissions" ("site_id","form_id","created_at","id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "form_submissions_subject_idx" ON "lumibase_form_submissions" USING gin ("subject_hashes");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "form_submissions_route_idx" ON "lumibase_form_submissions" ("route_after") WHERE status <> 'spam' AND (dispatched_at IS NULL OR notify_status = 'pending');
