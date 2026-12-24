-- 0095_feature_changes — history of feature changes (feature-lifecycle, v2.7.0).
--
-- One new site-scoped table; additive only, no backfill: history starts with
-- the first change made on this version. Code of the previous version does not
-- know the table and is unaffected. Site isolation is in rls-policies.sql;
-- re-apply it after migrating if you use it.
--
-- Hand-written to the 0040-0043 convention (re-runnable).
-- Rollback:
--   DROP TABLE IF EXISTS lumibase_feature_changes;
CREATE TABLE IF NOT EXISTS "lumibase_feature_changes" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"feature_key" text NOT NULL,
	"kind" text NOT NULL,
	"source" text NOT NULL,
	"targets" jsonb NOT NULL,
	"reason" text,
	"actor_type" text NOT NULL,
	"actor_user_id" text,
	"actor_api_key_id" text,
	"requested_by_agent" text,
	"requested_by_user_id" text,
	"approval_id" text,
	"reverts_change_id" text,
	"descriptor_schema_version" integer DEFAULT 1 NOT NULL,
	"cms_version" text,
	"created_at" timestamp DEFAULT now() NOT NULL,
	CONSTRAINT "feature_changes_kind_chk" CHECK ("kind" in ('change', 'rollback')),
	CONSTRAINT "feature_changes_source_chk" CHECK ("source" in ('agent_approval', 'rest_catalog', 'rest_flags', 'settings_api')),
	CONSTRAINT "feature_changes_actor_chk" CHECK ("actor_type" in ('user', 'api_key')),
	CONSTRAINT "feature_changes_reverts_chk" CHECK (("kind" = 'rollback') = ("reverts_change_id" is not null))
);
DO $$ BEGIN
  ALTER TABLE "lumibase_feature_changes" ADD CONSTRAINT "feature_changes_site_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE INDEX IF NOT EXISTS "feature_changes_site_idx" ON "lumibase_feature_changes" USING btree ("site_id", "id");
CREATE INDEX IF NOT EXISTS "feature_changes_site_feature_idx" ON "lumibase_feature_changes" USING btree ("site_id", "feature_key", "id");
CREATE UNIQUE INDEX IF NOT EXISTS "feature_changes_reverts_unique" ON "lumibase_feature_changes" USING btree ("site_id", "reverts_change_id") WHERE "reverts_change_id" is not null;
