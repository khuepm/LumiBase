-- 0080_identity_pools — separate end-user populations on one instance (#1202).
--
-- Adds lumibase_identity_pools with one default pool ('__default__'), puts
-- every account in a pool (lumibase_users.pool_id NOT NULL), and turns the
-- account-identity unique indexes into per-pool ones. The index NAMES do not
-- change, only their keys:
--   users_email_lower_unique              lower(email)      → (pool_id, lower(email))
--   users_email_canonical_unique          email_canonical   → (pool_id, email_canonical)
--   users_external_id_unique              external_id       → (pool_id, external_id)
--   user_identities_issuer_subject_unique (issuer, subject) → (pool_id, issuer, subject)
-- A site points its end users at a pool with lumibase_sites.end_user_pool_id;
-- NULL means the default pool, which is the behaviour before this migration.
--
-- Rolling upgrade (the previous app version keeps running while this applies
-- and until its last instance is replaced):
--   1. The pool table and the default pool row come first, so the foreign keys
--      below have a target.
--   2. users.pool_id is added with DEFAULT '__default__'. Adding a column with a
--      constant default is a catalogue-only change (no table rewrite), fills
--      every existing row, and lets the old app keep inserting accounts without
--      naming the column. SET NOT NULL follows and cannot fail: no row is NULL.
--      user_identities.pool_id is filled by a BEFORE INSERT trigger from the
--      account, so the old app's identity inserts are pooled correctly too.
--   3. Each per-pool unique index is built under a temporary name, the global
--      index is dropped and the new one renamed to the global one's name, in
--      one statement, so there is no instant with no uniqueness guard. The
--      name is kept on purpose: the previous version recognises a duplicate
--      address only by constraint name (`users_email_lower_unique`,
--      `users_email_canonical_unique` in its EMAIL_IDENTITY_CONSTRAINTS) and
--      would answer 500 instead of 409 under any other name. With the names
--      unchanged, old and new instances classify the violation identically.
--      While only the default pool holds accounts every row has the same
--      pool_id, so (pool_id, x) is unique exactly when x is, and the build
--      cannot fail on data the global index already accepted.
--   4. ONLY THE DEFAULT POOL MAY HOLD ACCOUNTS UNTIL EVERY INSTANCE RUNS THIS
--      VERSION. Nothing in the database stops a new instance's admin API from
--      creating a second pool (and the instance has no registry of which app
--      versions are still running), so this is an operator rule: create
--      identity pools and assign them to sites only after the rollout has
--      finished. An old instance reads accounts by address without a pool and
--      would sign in / reset / provision against whichever pool's row it finds.
--   Known limit of the window: the previous version infers two ON CONFLICT
--   targets from the global index keys — `ON CONFLICT (external_id)`
--   (external-issuer JIT creation) and `ON CONFLICT (issuer, subject)` (social
--   identity link). Postgres cannot infer them from a wider index, so on an old
--   instance those two inserts fail with 42P10 until it is replaced. The
--   statement errors before writing; nothing is half-written. Every other
--   old-version path is unaffected.
--
-- Locks and duration. The migration runner applies every pending migration in
-- ONE transaction (packages/database/src/migration-runner.ts), so CREATE INDEX
-- CONCURRENTLY is not available here and every lock below is held until the
-- whole batch commits:
--   - ALTER TABLE ... ADD COLUMN / SET NOT NULL / ADD CONSTRAINT take ACCESS
--     EXCLUSIVE on lumibase_users and lumibase_user_identities: reads AND
--     writes of accounts (every sign-in) wait until commit.
--   - SET NOT NULL scans the table; the foreign keys are validated with a
--     full scan; each unique index build sorts the whole table.
-- On an instance with many accounts, run this in a maintenance window or
-- expect sign-ins to stall for the duration. Splitting the foreign keys into
-- ADD ... NOT VALID + VALIDATE CONSTRAINT, or adding a CHECK (pool_id IS NOT
-- NULL) NOT VALID before SET NOT NULL, would only help if they ran in separate
-- transactions: inside this one the ACCESS EXCLUSIVE lock from ADD COLUMN is
-- already held, and the scans are the same, so it is not done.
--
-- Membership compatibility is enforced here, not only in services: a
-- membership may join a user and a site only when the user is in the default
-- pool or the user's pool is the site's end_user_pool_id. Triggers check it on
-- membership insert/update, refuse a site pool change that would strand
-- existing members, and make users.pool_id immutable. All raise 23514 with a
-- named constraint so the app can answer 409. (Default-pool end users of a site
-- that is being given a pool are refused by the admin API, 409
-- SITE_HAS_END_USERS, not by the trigger.)
--
-- The strict-site identity key (#794, 0027) is prefixed with the pool for
-- non-default pools, so a staff account and an end-user account with the same
-- mailbox can both be members of one strict site. Default-pool keys are
-- unchanged.
--
-- Not in rls-policies.sql: pools are instance-level like lumibase_users.
-- Re-runnable (IF NOT EXISTS / duplicate_object guards, CREATE OR REPLACE, and
-- the index swaps skip an index that is already per-pool).
-- Rollback (only while no account is outside the default pool; the global
-- indexes cannot be rebuilt once an address exists in two pools). The index
-- swap mirrors the forward one, so the names stay what the old app expects:
--   DROP TRIGGER IF EXISTS user_sites_pool_compat_trg ON lumibase_user_sites;
--   DROP TRIGGER IF EXISTS sites_end_user_pool_trg ON lumibase_sites;
--   DROP TRIGGER IF EXISTS users_pool_immutable_trg ON lumibase_users;
--   DROP TRIGGER IF EXISTS user_identities_pool_trg ON lumibase_user_identities;
--   DROP FUNCTION IF EXISTS lumibase_user_sites_pool_compat();
--   DROP FUNCTION IF EXISTS lumibase_sites_end_user_pool_guard();
--   DROP FUNCTION IF EXISTS lumibase_users_pool_immutable();
--   DROP FUNCTION IF EXISTS lumibase_user_identities_pool();
--   -- restore the 0027 bodies of lumibase_user_sites_identity_key() and
--   -- lumibase_users_rekey_memberships() (no pool prefix), then, per index:
--   CREATE UNIQUE INDEX users_email_lower_unique_rb ON lumibase_users (lower(email));
--   DROP INDEX users_email_lower_unique;
--   ALTER INDEX users_email_lower_unique_rb RENAME TO users_email_lower_unique;
--   CREATE UNIQUE INDEX users_email_canonical_unique_rb ON lumibase_users (email_canonical);
--   DROP INDEX users_email_canonical_unique;
--   ALTER INDEX users_email_canonical_unique_rb RENAME TO users_email_canonical_unique;
--   CREATE UNIQUE INDEX users_external_id_unique_rb ON lumibase_users (external_id);
--   DROP INDEX users_external_id_unique;
--   ALTER INDEX users_external_id_unique_rb RENAME TO users_external_id_unique;
--   CREATE UNIQUE INDEX user_identities_issuer_subject_unique_rb ON lumibase_user_identities (issuer, subject);
--   DROP INDEX user_identities_issuer_subject_unique;
--   ALTER INDEX user_identities_issuer_subject_unique_rb RENAME TO user_identities_issuer_subject_unique;
--   ALTER TABLE lumibase_user_identities DROP CONSTRAINT IF EXISTS lumibase_user_identities_user_pool_fk;
--   ALTER TABLE lumibase_user_identities DROP COLUMN IF EXISTS pool_id;
--   DROP INDEX IF EXISTS users_id_pool_unique;
--   ALTER TABLE lumibase_sites DROP COLUMN IF EXISTS end_user_pool_id;
--   ALTER TABLE lumibase_users DROP COLUMN IF EXISTS pool_id;
--   DROP TABLE IF EXISTS lumibase_identity_pools;
--   (Dropping users.pool_id also drops the per-pool indexes that include it,
--   so run the index swap above BEFORE the column drop, as listed.)
CREATE TABLE IF NOT EXISTS "lumibase_identity_pools" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"policy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL,
	"updated_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
INSERT INTO "lumibase_identity_pools" ("id", "name") VALUES ('__default__', 'Default') ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
ALTER TABLE "lumibase_users" ADD COLUMN IF NOT EXISTS "pool_id" text DEFAULT '__default__';
--> statement-breakpoint
UPDATE "lumibase_users" SET "pool_id" = '__default__' WHERE "pool_id" IS NULL;
--> statement-breakpoint
ALTER TABLE "lumibase_users" ALTER COLUMN "pool_id" SET DEFAULT '__default__';
--> statement-breakpoint
ALTER TABLE "lumibase_users" ALTER COLUMN "pool_id" SET NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_users" ADD CONSTRAINT "lumibase_users_pool_id_fk" FOREIGN KEY ("pool_id") REFERENCES "lumibase_identity_pools"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
ALTER TABLE "lumibase_sites" ADD COLUMN IF NOT EXISTS "end_user_pool_id" text;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_sites" ADD CONSTRAINT "lumibase_sites_end_user_pool_id_fk" FOREIGN KEY ("end_user_pool_id") REFERENCES "lumibase_identity_pools"("id") ON DELETE restrict ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_sites" ADD CONSTRAINT "sites_end_user_pool_not_default" CHECK ("end_user_pool_id" IS NULL OR "end_user_pool_id" <> '__default__');
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "users_id_pool_unique" ON "lumibase_users" USING btree ("id","pool_id");
--> statement-breakpoint
ALTER TABLE "lumibase_user_identities" ADD COLUMN IF NOT EXISTS "pool_id" text DEFAULT '__default__';
--> statement-breakpoint
UPDATE "lumibase_user_identities" ui SET "pool_id" = u."pool_id"
  FROM "lumibase_users" u WHERE u."id" = ui."user_id" AND ui."pool_id" IS DISTINCT FROM u."pool_id";
--> statement-breakpoint
ALTER TABLE "lumibase_user_identities" ALTER COLUMN "pool_id" SET NOT NULL;
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "lumibase_user_identities" ADD CONSTRAINT "lumibase_user_identities_user_pool_fk" FOREIGN KEY ("user_id","pool_id") REFERENCES "lumibase_users"("id","pool_id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
-- An identity is always in its account's pool: writers never set pool_id.
CREATE OR REPLACE FUNCTION lumibase_user_identities_pool() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  SELECT pool_id INTO NEW.pool_id FROM lumibase_users WHERE id = NEW.user_id;
  IF NEW.pool_id IS NULL THEN NEW.pool_id := '__default__'; END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS user_identities_pool_trg ON lumibase_user_identities;
--> statement-breakpoint
CREATE TRIGGER user_identities_pool_trg BEFORE INSERT OR UPDATE OF user_id ON lumibase_user_identities
  FOR EACH ROW EXECUTE FUNCTION lumibase_user_identities_pool();
--> statement-breakpoint
-- Per-pool unique indexes under the SAME names as the global ones they
-- replace (see header): build under a temporary name, drop the global index,
-- rename. One DO block per index, so each swap is a single statement; a
-- re-run finds the index already per-pool (more than one key column) and
-- skips it.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('users_email_lower_unique') AND indnatts = 2) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "users_email_lower_unique_0080" ON "lumibase_users" USING btree ("pool_id", lower("email"));
    DROP INDEX IF EXISTS "users_email_lower_unique";
    ALTER INDEX "users_email_lower_unique_0080" RENAME TO "users_email_lower_unique";
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('users_email_canonical_unique') AND indnatts = 2) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "users_email_canonical_unique_0080" ON "lumibase_users" USING btree ("pool_id", "email_canonical");
    DROP INDEX IF EXISTS "users_email_canonical_unique";
    ALTER INDEX "users_email_canonical_unique_0080" RENAME TO "users_email_canonical_unique";
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('users_external_id_unique') AND indnatts = 2) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "users_external_id_unique_0080" ON "lumibase_users" USING btree ("pool_id", "external_id");
    DROP INDEX IF EXISTS "users_external_id_unique";
    ALTER INDEX "users_external_id_unique_0080" RENAME TO "users_external_id_unique";
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_index WHERE indexrelid = to_regclass('user_identities_issuer_subject_unique') AND indnatts = 3) THEN
    CREATE UNIQUE INDEX IF NOT EXISTS "user_identities_issuer_subject_unique_0080" ON "lumibase_user_identities" USING btree ("pool_id", "issuer", "subject");
    DROP INDEX IF EXISTS "user_identities_issuer_subject_unique";
    ALTER INDEX "user_identities_issuer_subject_unique_0080" RENAME TO "user_identities_issuer_subject_unique";
  END IF;
END $$;
--> statement-breakpoint
-- users.pool_id never changes: tokens, identities and memberships are bound to it.
CREATE OR REPLACE FUNCTION lumibase_users_pool_immutable() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.pool_id IS DISTINCT FROM OLD.pool_id THEN
    RAISE EXCEPTION 'users.pool_id is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'users_pool_immutable';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS users_pool_immutable_trg ON lumibase_users;
--> statement-breakpoint
CREATE TRIGGER users_pool_immutable_trg BEFORE UPDATE OF pool_id ON lumibase_users
  FOR EACH ROW EXECUTE FUNCTION lumibase_users_pool_immutable();
--> statement-breakpoint
-- A membership joins compatible pools: the user is in the default pool, or in
-- the site's end-user pool. FOR SHARE on the site serialises with a pool change
-- of that site (which holds the row lock of its UPDATE).
CREATE OR REPLACE FUNCTION lumibase_user_sites_pool_compat() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  user_pool text;
  site_pool text;
BEGIN
  SELECT pool_id INTO user_pool FROM lumibase_users WHERE id = NEW.user_id;
  IF user_pool IS NULL OR user_pool = '__default__' THEN RETURN NEW; END IF;
  SELECT end_user_pool_id INTO site_pool FROM lumibase_sites WHERE id = NEW.site_id FOR SHARE;
  IF site_pool IS DISTINCT FROM user_pool THEN
    RAISE EXCEPTION 'membership joins a user and a site of different identity pools'
      USING ERRCODE = '23514', CONSTRAINT = 'user_sites_pool_compatible';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS user_sites_pool_compat_trg ON lumibase_user_sites;
--> statement-breakpoint
CREATE TRIGGER user_sites_pool_compat_trg BEFORE INSERT OR UPDATE OF user_id, site_id ON lumibase_user_sites
  FOR EACH ROW EXECUTE FUNCTION lumibase_user_sites_pool_compat();
--> statement-breakpoint
-- A site's pool may change only while no member of another non-default pool
-- would be left behind.
CREATE OR REPLACE FUNCTION lumibase_sites_end_user_pool_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.end_user_pool_id IS DISTINCT FROM OLD.end_user_pool_id AND EXISTS (
    SELECT 1 FROM lumibase_user_sites us JOIN lumibase_users u ON u.id = us.user_id
     WHERE us.site_id = NEW.id AND u.pool_id <> '__default__'
       AND u.pool_id IS DISTINCT FROM NEW.end_user_pool_id
  ) THEN
    RAISE EXCEPTION 'site has end-user members in another identity pool'
      USING ERRCODE = '23514', CONSTRAINT = 'user_sites_pool_compatible';
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS sites_end_user_pool_trg ON lumibase_sites;
--> statement-breakpoint
CREATE TRIGGER sites_end_user_pool_trg BEFORE UPDATE OF end_user_pool_id ON lumibase_sites
  FOR EACH ROW EXECUTE FUNCTION lumibase_sites_end_user_pool_guard();
--> statement-breakpoint
-- Strict-site identity key (0027), pool-qualified outside the default pool so
-- a staff account and an end-user account with one mailbox are two keys.
CREATE OR REPLACE FUNCTION lumibase_user_sites_identity_key() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  site_strict boolean;
BEGIN
  SELECT email_identity_strict INTO site_strict FROM lumibase_sites WHERE id = NEW.site_id FOR SHARE;
  IF site_strict THEN
    SELECT CASE WHEN pool_id = '__default__' THEN email_root ELSE pool_id || '|' || email_root END
      INTO NEW.identity_key FROM lumibase_users WHERE id = NEW.user_id;
  ELSE
    NEW.identity_key := NULL;
  END IF;
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION lumibase_users_rekey_memberships() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE lumibase_user_sites
     SET identity_key = CASE WHEN NEW.pool_id = '__default__' THEN NEW.email_root ELSE NEW.pool_id || '|' || NEW.email_root END
   WHERE user_id = NEW.id AND identity_key IS NOT NULL;
  RETURN NULL;
END $$;
