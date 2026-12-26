-- Change Feed: the reader's watermark is per site, and an open transaction
-- holds it for a bounded time only.
--
-- 0094 named the writer's advisory lock after the second alone, so the reader
-- of any site waited for the open event-writing transactions of all sites, for
-- as long as they stayed open. It also took one lock per distinct second.
--
-- A writing transaction now holds, per site (class = hashtext of the site):
--
--   write lock   key = second of its first event. Taken by the BEFORE INSERT
--                trigger that stamps `occurred_at` (a column default cannot
--                see `site_id`). The reader ignores it once it is older than
--                60 seconds, so an idle transaction cannot stall its site.
--   commit lock  key = the same second, with bit 30 set. Taken by a deferred
--                constraint trigger, that is when the transaction commits.
--                The reader never ignores it.
--
-- Why ignoring an old write lock loses nothing: the commit trigger takes the
-- commit lock first and then looks at the clock. If the first event is at most
-- 30 seconds old, the write lock was still honoured when the commit lock was
-- taken, and the commit lock covers the rest of the commit however long it
-- takes. If it is older, every event the transaction stamped is stamped again
-- with the clock of the commit, behind the commit lock, so it lands after
-- every cursor. Either way no event becomes visible below a position a reader
-- was allowed to pass. The price: `occurred_at` of a transaction older than 30
-- seconds is the time of its commit, not of its writes.
--
-- Both triggers take a lock BEFORE they read the clock for a stamp, so a
-- reader that did not see the lock looked before the stamp was made.
--
-- The write trigger also takes the lock of 0094 (class 1667522659), once per
-- transaction, so that instances still running the previous release keep
-- their protection while the new one rolls out. New readers ignore that class
-- once this migration is in. Remove it in a later migration.
--
-- Only DDL: runs as a NOSUPERUSER owner under FORCE ROW LEVEL SECURITY.

CREATE OR REPLACE FUNCTION lumibase_cdc_stamp_event() RETURNS trigger
LANGUAGE plpgsql VOLATILE AS $$
DECLARE
  held text;
  site_class int;
  lock_second int;
BEGIN
  IF NEW.occurred_at IS NOT NULL THEN
    RETURN NEW; -- an explicit time is kept and takes no lock, as before
  END IF;
  -- Transaction-local, and undone with the locks when a savepoint rolls back.
  held := coalesce(current_setting('lumibase.cdc_feed_locks', true), '');
  site_class := hashtext('lumibase.cdc.feed:' || NEW.site_id);
  IF position('|w' || site_class || '|' IN held) = 0 THEN
    -- Seconds since 2026-01-01 UTC, as in 0094.
    lock_second := (floor(extract(epoch FROM clock_timestamp())) - 1767225600)::int;
    PERFORM pg_advisory_xact_lock_shared(site_class, lock_second);
    held := held || '|w' || site_class || '|';
    IF position('|legacy|' IN held) = 0 THEN
      PERFORM pg_advisory_xact_lock_shared(1667522659, lock_second);
      held := held || '|legacy|';
    END IF;
    PERFORM set_config('lumibase.cdc_feed_locks', held, true);
  END IF;
  -- Read after the lock is held.
  NEW.occurred_at := date_trunc('milliseconds', clock_timestamp() AT TIME ZONE 'UTC');
  -- Milliseconds of the first event this transaction stamped.
  IF coalesce(current_setting('lumibase.cdc_feed_first', true), '') = '' THEN
    PERFORM set_config(
      'lumibase.cdc_feed_first',
      (extract(epoch FROM NEW.occurred_at) * 1000)::bigint::text,
      true
    );
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint

-- SECURITY DEFINER: the re-stamp is an UPDATE of the one row this trigger
-- fired for, which the transaction inserted itself. Run as the inserting role
-- it would need an UPDATE grant on the outbox and the row's site in
-- `app.site_id` at commit, and without either it would fail the commit or
-- change nothing. The owner is still bound by a forced row policy, so the
-- row's site is put in scope for that one statement.
CREATE OR REPLACE FUNCTION lumibase_cdc_restamp_event() RETURNS trigger
LANGUAGE plpgsql VOLATILE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  first_stamp text := coalesce(current_setting('lumibase.cdc_feed_first', true), '');
  first_ms bigint;
  held text;
  locked text;
  decision text;
  scope text;
BEGIN
  IF first_stamp = '' THEN
    RETURN NULL; -- this transaction stamped nothing
  END IF;
  first_ms := first_stamp::bigint;
  IF (extract(epoch FROM NEW.occurred_at) * 1000)::bigint < first_ms THEN
    RETURN NULL; -- older than the first stamp: an explicit `occurred_at`
  END IF;

  held := coalesce(current_setting('lumibase.cdc_feed_locks', true), '');
  IF position('|c' || hashtext('lumibase.cdc.feed:' || NEW.site_id) || '|' IN held) = 0 THEN
    -- The commit lock of every site this transaction wrote to, before the
    -- clock is read below.
    FOR locked IN SELECT m[1] FROM regexp_matches(held, '\|w(-?\d+)\|', 'g') AS m LOOP
      IF position('|c' || locked || '|' IN held) = 0 THEN
        PERFORM pg_advisory_xact_lock_shared(
          locked::int,
          ((first_ms / 1000 - 1767225600)::int | 1073741824)
        );
        held := held || '|c' || locked || '|';
      END IF;
    END LOOP;
    PERFORM set_config('lumibase.cdc_feed_locks', held, true);
  END IF;

  -- Decided once per transaction.
  decision := coalesce(current_setting('lumibase.cdc_feed_commit', true), '');
  IF decision = '' THEN
    decision := CASE
      WHEN first_ms < (extract(epoch FROM clock_timestamp()) * 1000)::bigint - 30000 THEN 'restamp'
      ELSE 'keep'
    END;
    PERFORM set_config('lumibase.cdc_feed_commit', decision, true);
  END IF;

  IF decision = 'restamp' THEN
    scope := current_setting('app.site_id', true);
    PERFORM set_config('app.site_id', NEW.site_id, true);
    -- Changes no row when the transaction deleted the event again.
    EXECUTE format(
      'UPDATE %I.%I SET occurred_at = date_trunc(''milliseconds'', clock_timestamp() AT TIME ZONE ''UTC'')'
        || ' WHERE id = $1 AND site_id = $2',
      TG_TABLE_SCHEMA, TG_TABLE_NAME
    ) USING NEW.id, NEW.site_id;
    PERFORM set_config('app.site_id', coalesce(scope, ''), true);
  END IF;
  RETURN NULL;
END;
$$;
--> statement-breakpoint

-- The table changes need a lock that waits for every open transaction that
-- wrote an event, and while it waits every insert and read of the outbox
-- waits behind it. Give up after 10 seconds instead of stalling the feed.
DO $$
DECLARE
  previous text := current_setting('lock_timeout');
BEGIN
  SET LOCAL lock_timeout = '10s';
  DROP TRIGGER IF EXISTS "lumibase_cdc_stamp_event" ON "lumibase_cdc_change_events";
  CREATE TRIGGER "lumibase_cdc_stamp_event"
    BEFORE INSERT ON "lumibase_cdc_change_events"
    FOR EACH ROW EXECUTE FUNCTION lumibase_cdc_stamp_event();
  DROP TRIGGER IF EXISTS "lumibase_cdc_restamp_event" ON "lumibase_cdc_change_events";
  CREATE CONSTRAINT TRIGGER "lumibase_cdc_restamp_event"
    AFTER INSERT ON "lumibase_cdc_change_events"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION lumibase_cdc_restamp_event();
  -- Last: readers stop honouring the lock of 0094 once the default is gone.
  ALTER TABLE "lumibase_cdc_change_events" ALTER COLUMN "occurred_at" DROP DEFAULT;
  PERFORM set_config('lock_timeout', previous, true);
EXCEPTION WHEN lock_not_available THEN
  RAISE EXCEPTION 'Migration 0095 could not lock lumibase_cdc_change_events within 10 seconds: a transaction that wrote change events is still open. Nothing was changed. Run the migration again when that transaction has finished.'
    USING ERRCODE = 'lock_not_available';
END;
$$;
--> statement-breakpoint

DROP FUNCTION IF EXISTS lumibase_cdc_event_time();
--> statement-breakpoint
DROP FUNCTION IF EXISTS lumibase_cdc_feed_lock(text, timestamptz, boolean);
