-- QA 2026-12-19 (RT-02) — Change Feed cursor re-sent its own event.
--
-- A feed cursor carries `occurred_at` in milliseconds (`occurredAtMs`), but
-- the column kept Postgres' microseconds. The reader compared the stored value
-- against the cursor's millisecond timestamp, so the event at the cursor read
-- as strictly later than the cursor and came back on every poll; events that
-- shared a millisecond could also be skipped, because SQL ordered them by
-- microseconds while the cursor ordered them by id.
--
-- Storing milliseconds makes the stored keyset and the cursor keyset the same
-- value, and keeps the (site_id, occurred_at, id) indexes usable. Existing
-- values are rounded; ties inside a millisecond fall back to the id.
-- Rewrites the outbox, which retention keeps bounded.

ALTER TABLE "lumibase_cdc_change_events"
  ALTER COLUMN "occurred_at" TYPE timestamp(3);
--> statement-breakpoint

ALTER TABLE "lumibase_cdc_subscriptions"
  ALTER COLUMN "cursor_occurred_at" TYPE timestamp(3);
