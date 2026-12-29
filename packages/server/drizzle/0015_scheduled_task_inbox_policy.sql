ALTER TABLE "scheduled_tasks" ADD COLUMN IF NOT EXISTS "inbox_notify_policy" text DEFAULT 'errors_only' NOT NULL;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "scheduled_task_runs_session_idx" ON "scheduled_task_runs" USING btree ("session_id");
