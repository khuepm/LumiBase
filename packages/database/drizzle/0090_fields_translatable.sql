-- #1164 LM4 — `translatable` flag on field definitions (ADR-1164 §2).
--
-- A translatable field stores one value per language inside the item
-- (`data[field][languageCode]`). Until now the only marker was the interface
-- id `translatable-text`. This migration adds the flag and sets it on those
-- fields. Item data is not touched: those fields already store a map.

ALTER TABLE "lumibase_fields"
  ADD COLUMN IF NOT EXISTS "translatable" boolean DEFAULT false NOT NULL;
--> statement-breakpoint

UPDATE "lumibase_fields"
   SET "translatable" = true
 WHERE "interface" = 'translatable-text'
   AND "translatable" = false;
