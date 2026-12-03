-- 0058_marketplace_version_rows — one published global row per (slug, version) (#644, epic #643 M01).
--
-- `POST /marketplace/publish` now creates one global row (`site_id IS NULL`)
-- per published `(marketplace_slug, version)` instead of overwriting a single
-- row, and a published version is immutable. This partial unique index is the
-- database half of that rule: it backs the idempotent / `409 VERSION_IMMUTABLE`
-- check against concurrent publishes of the same version. Site installs,
-- drafts and pending submissions (`published_at IS NULL`) are not covered.
--
-- Additive, no backfill, re-runnable (IF NOT EXISTS). The extensions RLS
-- policy is unchanged (global rows stay readable; no rls-policies.sql change).
--
-- FAILS when two published global rows already share a slug + version (only
-- possible if the old overwrite flow published two drafts under one slug). The
-- guard below aborts with the offending pairs instead of a bare index error.
-- De-dup before re-running: keep the row whose bundle the listing should
-- serve and unpublish the others, e.g.
--   SELECT marketplace_slug, version, array_agg(id ORDER BY published_at)
--     FROM lumibase_extensions
--    WHERE site_id IS NULL AND marketplace_slug IS NOT NULL AND published_at IS NOT NULL
--    GROUP BY 1, 2 HAVING count(*) > 1;
--   UPDATE lumibase_extensions SET published_at = NULL WHERE id IN (<duplicates>);
--
-- Rollback: DROP INDEX IF EXISTS "extensions_published_slug_version_unique";
DO $$
DECLARE dupes text;
BEGIN
	SELECT string_agg(format('%s@%s (%s rows)', marketplace_slug, version, n), ', ')
	  INTO dupes
	  FROM (
		SELECT marketplace_slug, version, count(*) AS n
		  FROM "lumibase_extensions"
		 WHERE site_id IS NULL AND marketplace_slug IS NOT NULL AND published_at IS NOT NULL
		 GROUP BY marketplace_slug, version
		HAVING count(*) > 1
	  ) d;
	IF dupes IS NOT NULL THEN
		RAISE EXCEPTION '0058_marketplace_version_rows: duplicate published marketplace versions: %. De-dup them (see the migration header) and re-run.', dupes;
	END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "extensions_published_slug_version_unique"
	ON "lumibase_extensions" USING btree ("marketplace_slug", "version")
	WHERE "site_id" IS NULL AND "marketplace_slug" IS NOT NULL AND "published_at" IS NOT NULL;
