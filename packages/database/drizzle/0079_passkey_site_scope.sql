-- 0079_passkey_site_scope — frontend passkeys bound to one site (#145).
--
-- A passkey with site_id NULL is a staff/Studio passkey (instance relying
-- party, as before). A passkey with site_id set was registered from that site's
-- frontend realm against the site's own relying party (`auth.frontendMfa`) and
-- only signs in to that site's frontend. Additive, nullable, no backfill: every
-- existing row stays a staff passkey.
--
-- Not added to rls-policies.sql: staff rows have no site, and every read is by
-- user_id or credential_id (the same reason the table was never listed).
--
-- Re-runnable (IF NOT EXISTS / duplicate_object guards).
-- Rollback:
--   DROP INDEX IF EXISTS user_passkeys_site_idx;
--   ALTER TABLE lumibase_user_passkeys DROP COLUMN IF EXISTS site_id;
ALTER TABLE "lumibase_user_passkeys" ADD COLUMN IF NOT EXISTS "site_id" text;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_user_passkeys" ADD CONSTRAINT "lumibase_user_passkeys_site_id_lumibase_sites_id_fk" FOREIGN KEY ("site_id") REFERENCES "public"."lumibase_sites"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "user_passkeys_site_idx" ON "lumibase_user_passkeys" USING btree ("site_id");
