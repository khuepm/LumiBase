-- 0058_instance_provisionings — instance-plane provisioning receipts (#1108).
--
-- One new platform table; additive only, no backfill. A row is written in the
-- same transaction as the organization, first site, owner membership and
-- optional subdomain it describes, so it exists only for committed
-- provisionings. Unique per Idempotency-Key: a replay resolves to the same
-- receipt. No site scope — RLS is enabled and forced with no policy in
-- rls-policies.sql (system role only); re-apply it after migrating.
--
-- Hand-written to the 0040-0043 convention (re-runnable).
-- Rollback:
--   DROP TABLE IF EXISTS lumibase_instance_provisionings;
CREATE TABLE IF NOT EXISTS "lumibase_instance_provisionings" (
	"id" text PRIMARY KEY NOT NULL,
	"idempotency_key" text NOT NULL,
	"fingerprint" text NOT NULL,
	"organization_id" text NOT NULL,
	"site_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"credential_fingerprint" text NOT NULL,
	"response_status" integer NOT NULL,
	"response" jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
DO $$ BEGIN
  ALTER TABLE "lumibase_instance_provisionings" ADD CONSTRAINT "instance_provisionings_organization_id_fk" FOREIGN KEY ("organization_id") REFERENCES "public"."lumibase_organizations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION WHEN duplicate_object THEN NULL; END $$;
CREATE UNIQUE INDEX IF NOT EXISTS "instance_provisionings_key_unique" ON "lumibase_instance_provisionings" USING btree ("idempotency_key");
