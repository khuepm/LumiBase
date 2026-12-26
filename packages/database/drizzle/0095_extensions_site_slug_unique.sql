-- One installed copy of a marketplace listing per site.
--
-- `POST /marketplace/extensions/:slug/install` checked for an existing row and
-- then inserted, so two concurrent installs of one slug both passed the check.
-- The index makes the database refuse the second row; the route answers
-- `409 ALREADY_INSTALLED`.
--
-- 1. Remove the copies such installs left behind. Of each (site_id,
--    marketplace_slug) group one row stays: an enabled copy before a disabled
--    one, then the highest version, then the newest. Nothing is merged into
--    it: it keeps its own granted capabilities, so no bundle gains a grant an
--    admin gave to another copy.
--    Every removed row is first copied, whole, to
--    `lumibase_extensions_dedupe_0095` with the id of the copy that stayed
--    (`kept_id`). The table is created only when there is something to remove,
--    has row level security enabled and no policy (the owner and BYPASSRLS
--    roles read it), and can be dropped once reviewed.
--    `lumibase_agent_tools.extension_id` of a removed copy is repointed to the
--    copy that stayed.
--    Catalog rows (site_id IS NULL) keep one row per published version and are
--    not touched.
-- 2. Add the partial unique index.
--
-- `rls-policies.sql` forces row level security on `lumibase_extensions`, and
-- under it a non-superuser owner sees no site row: the cleanup would remove
-- nothing and the index would then fail. FORCE is lifted for this transaction
-- and put back.

DO $$
DECLARE
  forced boolean;
  removed integer;
BEGIN
  SELECT c.relforcerowsecurity INTO forced
  FROM pg_class c WHERE c.oid = 'lumibase_extensions'::regclass;
  IF forced THEN
    ALTER TABLE "lumibase_extensions" NO FORCE ROW LEVEL SECURITY;
  END IF;

  CREATE TEMP TABLE lumibase_extensions_dedupe_rank ON COMMIT DROP AS
  SELECT e."id",
         first_value(e."id") OVER w AS kept_id,
         row_number() OVER w AS rn
  FROM "lumibase_extensions" e
  WHERE e."site_id" IS NOT NULL AND e."marketplace_slug" IS NOT NULL
  WINDOW w AS (
    PARTITION BY e."site_id", e."marketplace_slug"
    ORDER BY e."enabled" DESC,
             string_to_array(substring(e."version" from '^[0-9]+(?:\.[0-9]+)*'), '.')::numeric[] DESC NULLS LAST,
             e."created_at" DESC,
             e."id" DESC
  );

  SELECT count(*) INTO removed FROM lumibase_extensions_dedupe_rank WHERE rn > 1;

  IF removed > 0 THEN
    CREATE TABLE IF NOT EXISTS "lumibase_extensions_dedupe_0095" AS
    SELECT e.*, r.kept_id, now() AS removed_at
    FROM "lumibase_extensions" e
    JOIN lumibase_extensions_dedupe_rank r ON r."id" = e."id"
    WHERE false;
    ALTER TABLE "lumibase_extensions_dedupe_0095" ENABLE ROW LEVEL SECURITY;

    INSERT INTO "lumibase_extensions_dedupe_0095"
    SELECT e.*, r.kept_id, now()
    FROM "lumibase_extensions" e
    JOIN lumibase_extensions_dedupe_rank r ON r."id" = e."id"
    WHERE r.rn > 1;

    UPDATE "lumibase_agent_tools" t
    SET "extension_id" = r.kept_id
    FROM lumibase_extensions_dedupe_rank r
    WHERE r.rn > 1 AND t."extension_id" = r."id";

    DELETE FROM "lumibase_extensions" e
    USING lumibase_extensions_dedupe_rank r
    WHERE r.rn > 1 AND e."id" = r."id";

    RAISE NOTICE '0095: removed % duplicate installed extension row(s); copies are in lumibase_extensions_dedupe_0095', removed;
  END IF;

  DROP TABLE lumibase_extensions_dedupe_rank;

  IF forced THEN
    ALTER TABLE "lumibase_extensions" FORCE ROW LEVEL SECURITY;
  END IF;
END $$;
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "extensions_site_marketplace_slug_uq"
  ON "lumibase_extensions" ("site_id", "marketplace_slug")
  WHERE "site_id" IS NOT NULL AND "marketplace_slug" IS NOT NULL;
