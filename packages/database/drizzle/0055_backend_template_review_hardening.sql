-- 0055_backend_template_review_hardening — epic #900 review P1s (BT03–BT06, BT04).
--
-- 1. Cross-site seed leak. Plans (`snapshot`) and installations (`baseline`)
--    live in the TARGET site and are readable by its admins, but they held the
--    whole source revision, including seed packs the caller did not choose —
--    for a private template of another site, that site's sample data. From now
--    on only the schema and the chosen pack are stored; this migration strips
--    the other packs from existing rows. `snapshot_digest` addresses what is
--    stored (`digest` stays the source revision's identity). Open plans
--    without it are closed: they must be planned again.
-- 2. Crash recovery. `effects_completed_at` is set once the effects that leave
--    the database (cache invalidation, CDC dispatch) ran after commit. A row
--    left NULL by a worker that died between commit and effects is finished by
--    a retry of the same install or by the reconcile sweep. Existing rows are
--    left NULL on purpose: the sweep replays their (idempotent) effects once.
--
-- Additive + a data scrub; re-runnable. Rollback:
--   ALTER TABLE lumibase_backend_template_plans DROP COLUMN IF EXISTS snapshot_digest;
--   ALTER TABLE lumibase_backend_template_installations DROP COLUMN IF EXISTS effects_completed_at;
--   (the stripped seed packs are not restored: they were never the target's data).
ALTER TABLE "lumibase_backend_template_plans" ADD COLUMN IF NOT EXISTS "snapshot_digest" text;
ALTER TABLE "lumibase_backend_template_installations" ADD COLUMN IF NOT EXISTS "effects_completed_at" timestamp;
CREATE INDEX IF NOT EXISTS "backend_template_installations_effects_pending_idx"
  ON "lumibase_backend_template_installations" USING btree ("created_at")
  WHERE "effects_completed_at" IS NULL;

UPDATE "lumibase_backend_template_plans"
SET "snapshot" = CASE
    WHEN "seed_pack" IS NOT NULL AND "snapshot" -> 'seedPacks' ? "seed_pack"
      THEN jsonb_set("snapshot", '{seedPacks}', jsonb_build_object("seed_pack", "snapshot" -> 'seedPacks' -> "seed_pack"))
    ELSE "snapshot" - 'seedPacks'
  END
WHERE "snapshot" ? 'seedPacks';

UPDATE "lumibase_backend_template_plans"
SET "status" = 'invalidated', "updated_at" = now()
WHERE "snapshot_digest" IS NULL AND "status" IN ('planned', 'awaiting_approval');

UPDATE "lumibase_backend_template_installations"
SET "baseline" = CASE
    WHEN "seed_pack" IS NOT NULL AND "baseline" -> 'seedPacks' ? "seed_pack"
      THEN jsonb_set("baseline", '{seedPacks}', jsonb_build_object("seed_pack", "baseline" -> 'seedPacks' -> "seed_pack"))
    ELSE "baseline" - 'seedPacks'
  END
WHERE "baseline" ? 'seedPacks';
