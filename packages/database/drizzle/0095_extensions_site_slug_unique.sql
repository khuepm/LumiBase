-- One installed copy of a marketplace listing per site.
--
-- `POST /marketplace/extensions/:slug/install` checked for an existing row and
-- then inserted, so two concurrent installs of one slug both passed the check.
-- The index makes the database refuse the second row; the route answers
-- `409 ALREADY_INSTALLED`.
--
-- 1. Remove the copies such installs left behind. Of each (site_id,
--    marketplace_slug) group one row stays: an enabled one before a disabled
--    one, then the oldest (the copy an admin configured), then the lowest id.
--    Catalog rows (site_id IS NULL) keep one row per published version and are
--    not touched.
-- 2. Add the partial unique index.

DELETE FROM "lumibase_extensions" e
USING (
  SELECT "id",
         row_number() OVER (
           PARTITION BY "site_id", "marketplace_slug"
           ORDER BY "enabled" DESC, "created_at" ASC, "id" ASC
         ) AS rn
  FROM "lumibase_extensions"
  WHERE "site_id" IS NOT NULL AND "marketplace_slug" IS NOT NULL
) d
WHERE e."id" = d."id" AND d.rn > 1;
--> statement-breakpoint

CREATE UNIQUE INDEX IF NOT EXISTS "extensions_site_marketplace_slug_uq"
  ON "lumibase_extensions" ("site_id", "marketplace_slug")
  WHERE "site_id" IS NOT NULL AND "marketplace_slug" IS NOT NULL;
