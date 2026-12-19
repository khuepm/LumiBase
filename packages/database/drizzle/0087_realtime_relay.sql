-- 0087_realtime_relay — large realtime messages between Docker replicas (#354).
--
-- The Postgres LISTEN/NOTIFY realtime transport cannot put more than 8000 bytes
-- in a notification. A larger message is stored here and only its id is
-- notified; the receiving replicas read it back. Rows live for about a minute
-- (pruned per site on the next large publish), so the table is UNLOGGED: it is
-- not written to the WAL, not replicated, and empty after a crash — all of
-- which is fine for an at-most-once relay. Unused when the transport is Redis
-- or in-process, and on Cloudflare.
--
-- Site-isolated: listed in rls-policies.sql — re-apply it after migrating.
--
-- Hand-written to the 0040-0043 convention (re-runnable).
-- Rollback:
--   DROP TABLE IF EXISTS lumibase_realtime_relay;
CREATE UNLOGGED TABLE IF NOT EXISTS "lumibase_realtime_relay" (
	"id" text PRIMARY KEY NOT NULL,
	"site_id" text NOT NULL,
	"origin" text NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "realtime_relay_site_created_idx" ON "lumibase_realtime_relay" USING btree ("site_id","created_at");
