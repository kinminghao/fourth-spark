CREATE TABLE IF NOT EXISTS "task_delegations" (
	"id" text PRIMARY KEY NOT NULL,
	"parent_session_id" text NOT NULL,
	"parent_repo_id" text NOT NULL,
	"target_peer_id" text,
	"target_peer_name" text NOT NULL,
	"target_repo_id" text NOT NULL,
	"target_repo_name" text NOT NULL,
	"child_session_id" text,
	"custom_agent_id" text,
	"custom_agent_name" text,
	"runtime_type" text,
	"title" text NOT NULL,
	"prompt" text NOT NULL,
	"depth" integer DEFAULT 1 NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"result_summary" text,
	"error" text,
	"todo_done" integer DEFAULT 0 NOT NULL,
	"todo_total" integer DEFAULT 0 NOT NULL,
	"auto_wake_parent" integer DEFAULT 0 NOT NULL,
	"parent_woken_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"finished_at" bigint
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_delegations_parent_idx" ON "task_delegations" USING btree ("parent_session_id","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_delegations_child_idx" ON "task_delegations" USING btree ("child_session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "task_delegations_status_idx" ON "task_delegations" USING btree ("status");
