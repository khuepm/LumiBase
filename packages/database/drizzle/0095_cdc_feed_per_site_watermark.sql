-- Change Feed: the reader's watermark is per site, and bounded in time.
--
-- 0094 named the writer's advisory lock after the second alone, so the reader
-- of any site waited for the open event-writing transactions of all sites, for
-- as long as they stayed open. It also took one lock per distinct second.
--
-- 1. The lock is named after the site and the second, and a transaction takes
--    it once per site: the second of its first event. `occurred_at` cannot
--    come from a column default any more, because a default does not see
--    `site_id`; a BEFORE INSERT trigger stamps it when the insert leaves it
--    NULL. An explicit `occurred_at` is kept and takes no lock, as before.
-- 2. The reader ignores a lock older than 60 seconds. So that this loses no
--    event, a transaction whose first stamped event is older than 30 seconds
--    when it commits gets its stamped events re-stamped with the commit-time
--    clock, in the order they were written, under a fresh lock. Their
--    `occurred_at` is then the time of the commit, not of the write.
--
-- Only DDL: runs as a NOSUPERUSER owner under FORCE ROW LEVEL SECURITY. The
-- functions run as the inserting role, so the re-stamp is subject to the same
-- site policy as the insert was.

CREATE OR REPLACE FUNCTION lumibase_cdc_feed_lock(p_site_id text, p_at timestamptz, p_per_second boolean)
RETURNS void
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  lock_class int := hashtext('lumibase.cdc.feed:' || p_site_id);
  -- Seconds since 2026-01-01 UTC, as in 0094.
  lock_second int := (floor(extract(epoch FROM p_at)) - 1767225600)::int;
  held text := coalesce(current_setting('lumibase.cdc_feed_locks', true), '');
  marker text := '|' || lock_class || CASE WHEN p_per_second THEN ':' || lock_second ELSE '' END || '|';
BEGIN
  IF position(marker IN held) > 0 THEN
    RETURN;
  END IF;
  PERFORM pg_advisory_xact_lock_shared(lock_class, lock_second);
  -- Transaction-local, and undone with the lock when a savepoint rolls back.
  PERFORM set_config('lumibase.cdc_feed_locks', held || marker, true);
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION lumibase_cdc_stamp_event() RETURNS trigger
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  written_at timestamptz;
BEGIN
  IF NEW.occurred_at IS NULL THEN
    written_at := clock_timestamp();
    PERFORM lumibase_cdc_feed_lock(NEW.site_id, written_at, false);
    NEW.occurred_at := date_trunc('milliseconds', written_at AT TIME ZONE 'UTC');
    -- Milliseconds of the first event this transaction stamped.
    IF coalesce(current_setting('lumibase.cdc_feed_first', true), '') = '' THEN
      PERFORM set_config(
        'lumibase.cdc_feed_first',
        (extract(epoch FROM NEW.occurred_at) * 1000)::bigint::text,
        true
      );
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

CREATE OR REPLACE FUNCTION lumibase_cdc_restamp_event() RETURNS trigger
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  first_stamp text := coalesce(current_setting('lumibase.cdc_feed_first', true), '');
  checked_at timestamptz;
BEGIN
  IF first_stamp = '' THEN
    RETURN NULL; -- this transaction stamped nothing
  END IF;
  checked_at := clock_timestamp();
  -- A row older than the first stamp carried an explicit `occurred_at`.
  IF (extract(epoch FROM NEW.occurred_at) * 1000)::bigint >= first_stamp::bigint
     AND first_stamp::bigint < (extract(epoch FROM checked_at) * 1000)::bigint - 30000 THEN
    PERFORM lumibase_cdc_feed_lock(NEW.site_id, checked_at, true);
    UPDATE "lumibase_cdc_change_events"
       SET "occurred_at" = date_trunc('milliseconds', checked_at AT TIME ZONE 'UTC')
     WHERE "id" = NEW.id AND "site_id" = NEW.site_id;
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

ALTER TABLE "lumibase_cdc_change_events" ALTER COLUMN "occurred_at" DROP DEFAULT;
--> statement-breakpoint

DROP TRIGGER IF EXISTS "lumibase_cdc_stamp_event" ON "lumibase_cdc_change_events";
--> statement-breakpoint
CREATE TRIGGER "lumibase_cdc_stamp_event"
  BEFORE INSERT ON "lumibase_cdc_change_events"
  FOR EACH ROW EXECUTE FUNCTION lumibase_cdc_stamp_event();
--> statement-breakpoint

DROP TRIGGER IF EXISTS "lumibase_cdc_restamp_event" ON "lumibase_cdc_change_events";
--> statement-breakpoint
CREATE CONSTRAINT TRIGGER "lumibase_cdc_restamp_event"
  AFTER INSERT ON "lumibase_cdc_change_events"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION lumibase_cdc_restamp_event();
--> statement-breakpoint

DROP FUNCTION IF EXISTS lumibase_cdc_event_time();
