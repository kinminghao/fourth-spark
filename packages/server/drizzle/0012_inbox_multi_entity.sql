ALTER TABLE "inbox_states" ADD COLUMN IF NOT EXISTS "issue_id" text;
--> statement-breakpoint
ALTER TABLE "inbox_states" ADD COLUMN IF NOT EXISTS "pr_id" text;
--> statement-breakpoint
ALTER TABLE "inbox_states" ADD CONSTRAINT "inbox_states_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "inbox_states" ADD CONSTRAINT "inbox_states_pr_id_pull_requests_id_fk" FOREIGN KEY ("pr_id") REFERENCES "public"."pull_requests"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_states_issue_idx" ON "inbox_states" USING btree ("issue_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_states_pr_idx" ON "inbox_states" USING btree ("pr_id");
