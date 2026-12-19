-- 0089_language_registry_backfill — keep the languages existing sites were shown.
--
-- Epic #1164 (ADR-1164 §3) makes the site setting `locales` the language
-- registry and removes the hard-coded `['en', 'vi']` that Studio and five
-- server readers used when a site had no such setting. From this version a
-- site without the row has exactly one language: its default language.
--
-- Sites created before this version were shown English and Vietnamese (and may
-- hold content in both) without ever storing the list. This writes it down for
-- them: default language first, then `en` and `vi`. The value uses the legacy
-- `{ supported }` shape, which the registry reader accepts and rewrites in the
-- current shape on the first change made through `/api/v1/languages`.
--
-- Data only, no schema change. Sites that already have a `locales` row are not
-- touched. Re-runnable (ON CONFLICT DO NOTHING on (site_id, key)).
-- Rollback: none needed; an admin can remove a language in Settings → Languages.
INSERT INTO "lumibase_settings" ("id", "site_id", "key", "value", "scope")
SELECT
  substr(replace(gen_random_uuid()::text, '-', ''), 1, 21),
  s."id",
  'locales',
  jsonb_build_object(
    'supported',
    (
      SELECT jsonb_agg(code ORDER BY ord)
      FROM (
        SELECT DISTINCT ON (code) code, ord
        FROM (VALUES (s."default_language", 0), ('en', 1), ('vi', 2)) AS v(code, ord)
        ORDER BY code, ord
      ) AS d
    )
  ),
  'site'
FROM "lumibase_sites" s
WHERE NOT EXISTS (
  SELECT 1 FROM "lumibase_settings" x WHERE x."site_id" = s."id" AND x."key" = 'locales'
)
ON CONFLICT ("site_id", "key") DO NOTHING;
