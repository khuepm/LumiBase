-- #1164 LM12 — per-language write permissions and translation status.
--
-- `lumibase_permissions.locales`: the languages a permission row lets a
-- principal write in translatable fields. NULL means every language, which is
-- what every existing row keeps.
--
-- `lumibase_items.translation_status`: workflow status of translated values,
-- `{ [field]: { [languageCode]: 'machine' | 'review' | 'approved' } }`. It is
-- stored beside `data`, never inside it (ADR-1164 §1). A value with no entry
-- is a draft; a language with no value is missing. Both are derived, so
-- existing items need no backfill.

ALTER TABLE "lumibase_permissions"
  ADD COLUMN IF NOT EXISTS "locales" jsonb;
--> statement-breakpoint

ALTER TABLE "lumibase_items"
  ADD COLUMN IF NOT EXISTS "translation_status" jsonb DEFAULT '{}'::jsonb NOT NULL;
