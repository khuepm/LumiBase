-- 0098_flow_revisions_mail_sends — flow history and the flow mail ledger (E06, v2.7.0).
--
-- Additive only: two new tables, no backfill, lumibase_flows and
-- lumibase_flow_runs are not altered. `lumibase_flow_revisions` holds
-- before-images, so existing flows need no first revision.
-- `lumibase_flow_mail_sends` is unique per (site, run, node): that index is
-- what makes a redelivered run send a mail at most once.
-- Re-runnable (IF NOT EXISTS / duplicate_object guards). Site-isolated:
-- re-apply packages/database/migrations/rls-policies.sql afterwards (both
-- tables are in its site_isolation list).
-- Rollback: none needed, older code ignores both tables. To remove them:
-- DROP TABLE IF EXISTS lumibase_flow_mail_sends, lumibase_flow_revisions;
CREATE TABLE IF NOT EXISTS "lumibase_flow_revisions" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"flow_id" text NOT NULL,
	"snapshot" jsonb NOT NULL,
	"reason" text NOT NULL,
	"author_type" text DEFAULT 'human' NOT NULL,
	"user_id" text,
	"approval_id" text,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "lumibase_flow_mail_sends" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"flow_id" text,
	"run_id" text NOT NULL,
	"node_id" text NOT NULL,
	"status" text DEFAULT 'sending' NOT NULL,
	"recipient_count" integer NOT NULL,
	"recipients_hash" text NOT NULL,
	"template_key" text,
	"error" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"finished_at" timestamp
);
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_flow_revisions" ADD CONSTRAINT "lumibase_flow_revisions_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_flow_revisions" ADD CONSTRAINT "lumibase_flow_revisions_flow_id_lumibase_flows_id_fk"
		FOREIGN KEY ("flow_id") REFERENCES "public"."lumibase_flows"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
	ALTER TABLE "lumibase_flow_mail_sends" ADD CONSTRAINT "lumibase_flow_mail_sends_site_id_lumibase_sites_id_fk"
		FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "flow_revisions_flow_idx" ON "lumibase_flow_revisions" USING btree ("site_id","flow_id","created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "flow_mail_sends_once" ON "lumibase_flow_mail_sends" USING btree ("site_id","run_id","node_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "flow_mail_sends_site_created_idx" ON "lumibase_flow_mail_sends" USING btree ("site_id","created_at");
