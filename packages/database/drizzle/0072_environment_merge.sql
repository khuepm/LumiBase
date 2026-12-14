-- #853 Phase E: three-way merge runs and their undo.
ALTER TABLE "lumibase_environment_merge_runs" DROP CONSTRAINT "environment_merge_runs_kind_chk";--> statement-breakpoint
ALTER TABLE "lumibase_environment_merge_runs" ADD CONSTRAINT "environment_merge_runs_kind_chk" CHECK ("kind" in ('schema', 'content', 'merge', 'revert'));--> statement-breakpoint
ALTER TABLE "lumibase_environment_merge_runs" DROP CONSTRAINT "environment_merge_runs_status_chk";--> statement-breakpoint
ALTER TABLE "lumibase_environment_merge_runs" ADD CONSTRAINT "environment_merge_runs_status_chk" CHECK ("status" in ('running', 'succeeded', 'failed', 'reverted'));
