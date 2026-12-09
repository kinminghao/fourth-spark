DROP INDEX "agent_memories_agent_idx";--> statement-breakpoint
DROP INDEX "issues_repo_state_idx";--> statement-breakpoint
DROP INDEX "sessions_repo_idx";--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "runtime_type" text DEFAULT 'opencode' NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "runtime_session_id" text;--> statement-breakpoint
UPDATE "sessions" SET "runtime_type" = COALESCE((SELECT "runtime_type" FROM "repos" WHERE "repos"."id" = "sessions"."repo_id"), 'opencode');--> statement-breakpoint
UPDATE "sessions" SET "runtime_session_id" = "id" WHERE "runtime_session_id" IS NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "pinned_at" bigint;--> statement-breakpoint
ALTER TABLE "issues" ADD CONSTRAINT "issues_parent_id_issues_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."issues"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sessions" ADD CONSTRAINT "sessions_parent_id_sessions_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sessions_repo_runtime_idx" ON "sessions" USING btree ("repo_id","runtime_type");--> statement-breakpoint
CREATE INDEX "agent_memories_agent_idx" ON "agent_memories" USING btree ("custom_agent_id","superseded_by");--> statement-breakpoint
CREATE INDEX "issues_repo_state_idx" ON "issues" USING btree ("repo_id","state","updated_at");--> statement-breakpoint
CREATE INDEX "sessions_repo_idx" ON "sessions" USING btree ("repo_id","time_updated");