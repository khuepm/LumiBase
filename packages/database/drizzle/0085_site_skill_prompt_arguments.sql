-- #345 (epic #361): MCP prompt templates on site skills.
--
-- Two columns on lumibase_site_skills:
--   arguments  the arguments an MCP client fills in (`{{name}}` in the body)
--   audience   who the prompt is offered to over MCP: 'admin' (the rule every
--              skill had so far) or 'capability'
--
-- Both carry a constant default, so adding them is a catalogue-only change (no
-- table rewrite), every existing row reads as "no arguments, admin only" — the
-- behaviour before this migration — and the previous app version keeps
-- inserting rows while this applies. Skill hashes do not change: a default
-- value is left out of the hashed content.
--
-- Idempotent (IF NOT EXISTS), safe to re-run.
ALTER TABLE "lumibase_site_skills" ADD COLUMN IF NOT EXISTS "arguments" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "lumibase_site_skills" ADD COLUMN IF NOT EXISTS "audience" text DEFAULT 'admin' NOT NULL;
