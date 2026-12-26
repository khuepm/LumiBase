-- Change Feed: no lost, reordered or falsely expired events
-- (spec cdc-extension-integration, tasks 18.1-18.4, 19.2).
--
-- 1. `occurred_at` was `now()`, the START of the writing transaction, so a
--    transaction longer than the reader's 2s safety lag committed events
--    behind consumers that had already read on. It is now stamped when the row
--    is written, and the writing transaction holds a shared advisory lock
--    named after that second until it commits. The reader looks the oldest such
--    lock up in pg_locks and never reads past it. Shared locks do not block
--    each other, and a rollback releases them.
-- 2. `now()` was stored in the session's time zone; the value is now UTC in
--    every session.
-- 3. Event ids are compared in byte order, the order `compareKeyset` uses in
--    the application, whatever collation the database has. Changing the
--    collation rebuilds the outbox indexes; retention keeps that table bounded.
-- 4. `lumibase_cdc_pruned` records the newest event retention deleted per site,
--    so a consumer gets 410 only when it missed something.

CREATE OR REPLACE FUNCTION lumibase_cdc_event_time() RETURNS timestamp(3)
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  written_at timestamptz := clock_timestamp();
BEGIN
  -- 1667522659 = this feed's lock class; key = seconds since 2026-01-01 UTC.
  PERFORM pg_advisory_xact_lock_shared(
    1667522659,
    (floor(extract(epoch FROM written_at)) - 1767225600)::int
  );
  RETURN date_trunc('milliseconds', written_at AT TIME ZONE 'UTC');
END;
$$;
--> statement-breakpoint

ALTER TABLE "lumibase_cdc_change_events"
  ALTER COLUMN "occurred_at" SET DEFAULT lumibase_cdc_event_time(),
  ALTER COLUMN "id" TYPE text COLLATE "C";
--> statement-breakpoint

ALTER TABLE "lumibase_cdc_subscriptions"
  ALTER COLUMN "cursor_id" TYPE text COLLATE "C";
--> statement-breakpoint

CREATE TABLE IF NOT EXISTS "lumibase_cdc_pruned" (
	"site_id" text PRIMARY KEY NOT NULL REFERENCES "lumibase_sites"("id") ON DELETE cascade,
	"occurred_at" timestamp(3) NOT NULL,
	"event_id" text COLLATE "C" NOT NULL
);
--> statement-breakpoint

-- What was pruned before this migration was not recorded, so cursors from
-- before it keep the old rule: older than the retention window means 410.
INSERT INTO "lumibase_cdc_pruned" ("site_id", "occurred_at", "event_id")
SELECT "id", date_trunc('milliseconds', now() AT TIME ZONE 'UTC'), '' FROM "lumibase_sites"
ON CONFLICT ("site_id") DO NOTHING;
