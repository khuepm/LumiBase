-- One installed copy of a marketplace listing per site.
--
-- `POST /marketplace/extensions/:slug/install` checked for an existing row and
-- then inserted, so two concurrent installs of one slug both passed the check.
-- The partial unique index makes the database refuse the second row; the route
-- answers `409 ALREADY_INSTALLED`.
--
-- The index is tried first. An index build reads every row whatever the row
-- level security, so when it succeeds there was no duplicate and nothing else
-- happens: no table rewrite, no ACCESS EXCLUSIVE lock.
--
-- Only when it fails on existing duplicates are those removed. Of each
-- (site_id, marketplace_slug) group one row stays, the first by:
--   1. enabled before disabled;
--   2. version, read as [v]MAJOR.MINOR.PATCH[-prerelease][+build]: a version of
--      that form before one that is not; then the higher MAJOR, MINOR, PATCH;
--      then a release before a pre-release of the same three numbers;
--   3. the newest (created_at), which also decides between two pre-releases of
--      the same numbers and between versions that are not of that form;
--   4. the highest id.
-- Nothing is merged into the row that stays: it keeps its own granted
-- capabilities, so no bundle gains a grant an admin gave to another copy.
--
-- Nothing is destroyed. Before a row is deleted it is copied, whole, as jsonb:
--   * `lumibase_extensions_dedupe_0095`: each removed extension row, with the
--     id of the copy that stayed (`kept_id`).
--   * `lumibase_agent_tools_dedupe_0095`: tool rows of a removed copy that are
--     not carried over. Per tool name the kept copy does not have, the newest
--     row of the removed copies is repointed to the kept copy. Every other
--     one is moved here: a second row of a name would compete with the kept
--     copy's own to be the effective definition (the newest `updated_at`).
-- Both tables are created only when they receive a row, have row level
-- security enabled and no policy (the owner and BYPASSRLS roles read them),
-- and can be dropped once reviewed.
-- Catalog rows (site_id IS NULL) keep one row per published version and are
-- not touched.
--
-- `rls-policies.sql` forces row level security on `lumibase_extensions`, and
-- under it an owner that is neither superuser nor BYPASSRLS sees no site row.
-- For that role only, and only on this path, FORCE is lifted (ACCESS EXCLUSIVE
-- until the migration transaction ends) and put back. Locks wait at most 30
-- seconds here, so a busy table fails the migration with a clear error instead
-- of queueing every request behind it; run it again.

DO $$
DECLARE
  forced boolean := false;
  bypasses boolean;
  removed integer;
  previous_lock_timeout text := current_setting('lock_timeout');
BEGIN
  PERFORM set_config('lock_timeout', '30s', true);

  BEGIN
    CREATE UNIQUE INDEX IF NOT EXISTS "extensions_site_marketplace_slug_uq"
      ON "lumibase_extensions" ("site_id", "marketplace_slug")
      WHERE "site_id" IS NOT NULL AND "marketplace_slug" IS NOT NULL;
    PERFORM set_config('lock_timeout', previous_lock_timeout, true);
    RETURN;
  EXCEPTION
    WHEN unique_violation THEN
      NULL; -- duplicates exist: remove them below, then build the index
    WHEN lock_not_available THEN
      RAISE EXCEPTION '0095: lumibase_extensions stayed locked by other sessions for 30s. Nothing was changed; run the migration again when the table is less busy.';
  END;

  BEGIN
    SELECT r.rolsuper OR r.rolbypassrls INTO bypasses FROM pg_roles r WHERE r.rolname = current_user;
    SELECT c.relforcerowsecurity INTO forced FROM pg_class c WHERE c.oid = 'lumibase_extensions'::regclass;
    forced := forced AND NOT coalesce(bypasses, false);
    IF forced THEN
      ALTER TABLE "lumibase_extensions" NO FORCE ROW LEVEL SECURITY;
    END IF;
    LOCK TABLE "lumibase_extensions" IN SHARE ROW EXCLUSIVE MODE;
  EXCEPTION
    WHEN lock_not_available THEN
      RAISE EXCEPTION '0095: lumibase_extensions stayed locked by other sessions for 30s. Nothing was changed; run the migration again when the table is less busy.';
  END;

  CREATE TABLE IF NOT EXISTS "lumibase_extensions_dedupe_0095" (
    "id" text PRIMARY KEY,
    "site_id" text NOT NULL,
    "marketplace_slug" text NOT NULL,
    "kept_id" text NOT NULL,
    "removed_at" timestamp NOT NULL DEFAULT now(),
    "row" jsonb NOT NULL
  );
  ALTER TABLE "lumibase_extensions_dedupe_0095" ENABLE ROW LEVEL SECURITY;

  INSERT INTO "lumibase_extensions_dedupe_0095" ("id", "site_id", "marketplace_slug", "kept_id", "row")
  SELECT ranked."id", ranked."site_id", ranked."marketplace_slug", ranked.kept_id, ranked.whole
  FROM (
    SELECT e."id", e."site_id", e."marketplace_slug", to_jsonb(e) AS whole,
           first_value(e."id") OVER w AS kept_id,
           row_number() OVER w AS rn
    FROM "lumibase_extensions" e
    CROSS JOIN LATERAL (
      SELECT regexp_match(
        regexp_replace(e."version", '^[vV]', ''),
        '^([0-9]+)\.([0-9]+)\.([0-9]+)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$'
      ) AS m
    ) v
    WHERE e."site_id" IS NOT NULL AND e."marketplace_slug" IS NOT NULL
    WINDOW w AS (
      PARTITION BY e."site_id", e."marketplace_slug"
      ORDER BY e."enabled" DESC,
               (v.m IS NOT NULL) DESC,
               (v.m)[1]::numeric DESC NULLS LAST,
               (v.m)[2]::numeric DESC NULLS LAST,
               (v.m)[3]::numeric DESC NULLS LAST,
               ((v.m)[4] IS NULL) DESC,
               e."created_at" DESC,
               e."id" DESC
    )
  ) ranked
  WHERE ranked.rn > 1
  ON CONFLICT ("id") DO NOTHING;

  -- Tool rows of the copies about to go. Per kept copy and tool name the kept
  -- copy does not have, the newest such row moves to the kept copy ...
  UPDATE "lumibase_agent_tools" t
  SET "extension_id" = pick."kept_id"
  FROM (
    SELECT DISTINCT ON (d."kept_id", t2."name") t2."id", d."kept_id"
    FROM "lumibase_agent_tools" t2
    JOIN "lumibase_extensions_dedupe_0095" d ON d."id" = t2."extension_id"
    WHERE NOT EXISTS (
      SELECT 1 FROM "lumibase_agent_tools" k
      WHERE k."extension_id" = d."kept_id" AND k."name" = t2."name"
    )
    ORDER BY d."kept_id", t2."name", t2."updated_at" DESC, t2."id" DESC
  ) pick
  WHERE t."id" = pick."id";

  -- ... and every other one is set aside: next to the kept copy's own row of
  -- that name it would compete to be the effective definition.
  IF EXISTS (
    SELECT 1 FROM "lumibase_agent_tools" t
    JOIN "lumibase_extensions_dedupe_0095" d ON d."id" = t."extension_id"
  ) THEN
    CREATE TABLE IF NOT EXISTS "lumibase_agent_tools_dedupe_0095" (
      "id" text PRIMARY KEY,
      "extension_id" text NOT NULL,
      "kept_extension_id" text NOT NULL,
      "removed_at" timestamp NOT NULL DEFAULT now(),
      "row" jsonb NOT NULL
    );
    ALTER TABLE "lumibase_agent_tools_dedupe_0095" ENABLE ROW LEVEL SECURITY;

    WITH moved AS (
      DELETE FROM "lumibase_agent_tools" t
      USING "lumibase_extensions_dedupe_0095" d
      WHERE t."extension_id" = d."id"
      RETURNING t."id", t."extension_id", d."kept_id", to_jsonb(t) AS whole
    )
    INSERT INTO "lumibase_agent_tools_dedupe_0095" ("id", "extension_id", "kept_extension_id", "row")
    SELECT moved."id", moved."extension_id", moved."kept_id", moved.whole FROM moved
    ON CONFLICT ("id") DO NOTHING;
  END IF;

  DELETE FROM "lumibase_extensions" e
  USING "lumibase_extensions_dedupe_0095" d
  WHERE e."id" = d."id";
  GET DIAGNOSTICS removed = ROW_COUNT;
  RAISE NOTICE '0095: removed % duplicate installed extension row(s); copies are in lumibase_extensions_dedupe_0095', removed;

  CREATE UNIQUE INDEX IF NOT EXISTS "extensions_site_marketplace_slug_uq"
    ON "lumibase_extensions" ("site_id", "marketplace_slug")
    WHERE "site_id" IS NOT NULL AND "marketplace_slug" IS NOT NULL;

  IF forced THEN
    ALTER TABLE "lumibase_extensions" FORCE ROW LEVEL SECURITY;
  END IF;
  PERFORM set_config('lock_timeout', previous_lock_timeout, true);
END $$;
