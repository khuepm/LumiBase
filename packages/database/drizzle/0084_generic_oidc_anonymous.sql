-- 0084_generic_oidc_anonymous — generic OIDC/OAuth2 social providers and
-- anonymous (guest) accounts of the frontend realm.
--
--   * lumibase_social_auth_providers: `kind` (builtin | oidc | oauth2),
--     `display_name`, `generic_config` (endpoints, scopes, claim mapping — no
--     secret) and `client_secret_ref` (an `env:LUMIBASE_OAUTH_*` reference).
--     Existing rows read as `builtin`, unchanged. The provider CHECK from 0033
--     (built-ins only) is widened: a built-in keeps kind `builtin`; any other
--     id must be a generic provider (`oidc` / `oauth2`) with a slug id. The
--     previous app version only writes built-in rows, which still pass.
--   * lumibase_user_identities.provider: the configured provider id that
--     linked the identity (display / unlink only). Null on existing rows.
--   * lumibase_users.is_anonymous / anonymous_expires_at, plus a partial index
--     the cleanup job scans. Existing rows read as non-anonymous.
--
-- Additive only, no backfill. Re-runnable (IF NOT EXISTS).
-- Rollback (after deleting generic rows):
--   ALTER TABLE lumibase_social_auth_providers DROP CONSTRAINT IF EXISTS social_auth_providers_provider_chk;
--   ALTER TABLE lumibase_social_auth_providers ADD CONSTRAINT social_auth_providers_provider_chk
--     CHECK (provider IN ('google', 'apple', 'github'));
--   DROP INDEX IF EXISTS users_anonymous_expiry_idx;
--   ALTER TABLE lumibase_users DROP COLUMN IF EXISTS anonymous_expires_at, DROP COLUMN IF EXISTS is_anonymous;
--   ALTER TABLE lumibase_user_identities DROP COLUMN IF EXISTS provider;
--   ALTER TABLE lumibase_social_auth_providers DROP COLUMN IF EXISTS client_secret_ref,
--     DROP COLUMN IF EXISTS generic_config, DROP COLUMN IF EXISTS display_name, DROP COLUMN IF EXISTS kind;
ALTER TABLE "lumibase_social_auth_providers" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'builtin' NOT NULL;
--> statement-breakpoint
ALTER TABLE "lumibase_social_auth_providers" ADD COLUMN IF NOT EXISTS "display_name" text;
--> statement-breakpoint
ALTER TABLE "lumibase_social_auth_providers" ADD COLUMN IF NOT EXISTS "generic_config" jsonb;
--> statement-breakpoint
ALTER TABLE "lumibase_social_auth_providers" ADD COLUMN IF NOT EXISTS "client_secret_ref" text;
--> statement-breakpoint
ALTER TABLE "lumibase_social_auth_providers" DROP CONSTRAINT IF EXISTS "social_auth_providers_provider_chk";
--> statement-breakpoint
ALTER TABLE "lumibase_social_auth_providers" ADD CONSTRAINT "social_auth_providers_provider_chk" CHECK (
  ("provider" IN ('google', 'apple', 'github') AND "kind" = 'builtin')
  OR ("kind" IN ('oidc', 'oauth2') AND "provider" ~ '^[a-z][a-z0-9-]{1,31}$' AND "provider" NOT IN ('google', 'apple', 'github'))
);
--> statement-breakpoint
ALTER TABLE "lumibase_user_identities" ADD COLUMN IF NOT EXISTS "provider" text;
--> statement-breakpoint
ALTER TABLE "lumibase_users" ADD COLUMN IF NOT EXISTS "is_anonymous" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "lumibase_users" ADD COLUMN IF NOT EXISTS "anonymous_expires_at" timestamp;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "users_anonymous_expiry_idx" ON "lumibase_users" ("anonymous_expires_at") WHERE "is_anonymous";
