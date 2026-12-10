CREATE TABLE IF NOT EXISTS "scheduled_tasks" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"repo_id" text NOT NULL,
	"custom_agent_id" text,
	"agent" text,
	"runtime_type" text,
	"prompt" text NOT NULL,
	"schedule_type" text DEFAULT 'cron' NOT NULL,
	"cron_expr" text,
	"run_at" bigint,
	"timezone" text DEFAULT 'UTC' NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"overlap_policy" text DEFAULT 'skip' NOT NULL,
	"max_consecutive_failures" integer DEFAULT 3 NOT NULL,
	"consecutive_failures" integer DEFAULT 0 NOT NULL,
	"created_by" text DEFAULT 'user' NOT NULL,
	"created_by_session_id" text,
	"last_run_at" bigint,
	"last_status" text,
	"last_error" text,
	"last_session_id" text,
	"next_run_at" bigint,
	"run_count" integer DEFAULT 0 NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "scheduled_task_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"task_id" text NOT NULL,
	"session_id" text,
	"trigger_type" text DEFAULT 'schedule' NOT NULL,
	"status" text DEFAULT 'running' NOT NULL,
	"error" text,
	"started_at" bigint NOT NULL,
	"finished_at" bigint
);
--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD CONSTRAINT "scheduled_tasks_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD CONSTRAINT "scheduled_tasks_custom_agent_id_custom_agents_id_fk" FOREIGN KEY ("custom_agent_id") REFERENCES "public"."custom_agents"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD CONSTRAINT "scheduled_tasks_created_by_session_id_sessions_id_fk" FOREIGN KEY ("created_by_session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "scheduled_tasks" ADD CONSTRAINT "scheduled_tasks_last_session_id_sessions_id_fk" FOREIGN KEY ("last_session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD CONSTRAINT "scheduled_task_runs_task_id_scheduled_tasks_id_fk" FOREIGN KEY ("task_id") REFERENCES "public"."scheduled_tasks"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "scheduled_task_runs" ADD CONSTRAINT "scheduled_task_runs_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE set null ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_tasks_due_idx" ON "scheduled_tasks" USING btree ("enabled","next_run_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_tasks_repo_idx" ON "scheduled_tasks" USING btree ("repo_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_tasks_agent_idx" ON "scheduled_tasks" USING btree ("custom_agent_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_task_runs_task_idx" ON "scheduled_task_runs" USING btree ("task_id","started_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_task_runs_status_idx" ON "scheduled_task_runs" USING btree ("status");
