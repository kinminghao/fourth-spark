ALTER TABLE "repos" ADD COLUMN IF NOT EXISTS "kind" text DEFAULT 'repo' NOT NULL;
--> statement-breakpoint
ALTER TABLE "custom_agents" ADD COLUMN IF NOT EXISTS "role" text DEFAULT 'worker' NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_delegations" ADD COLUMN IF NOT EXISTS "risk_level" text DEFAULT 'L1' NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_delegations" ADD COLUMN IF NOT EXISTS "acceptance_criteria" jsonb;
--> statement-breakpoint
ALTER TABLE "task_delegations" ADD COLUMN IF NOT EXISTS "max_rounds" integer DEFAULT 3 NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_delegations" ADD COLUMN IF NOT EXISTS "followup_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "task_delegations" ADD COLUMN IF NOT EXISTS "artifacts" jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "commander_approvals" (
	"id" text PRIMARY KEY NOT NULL,
	"session_id" text NOT NULL,
	"repo_id" text DEFAULT '__commander__' NOT NULL,
	"gate_type" text DEFAULT 'plan' NOT NULL,
	"risk_level" text DEFAULT 'L2' NOT NULL,
	"title" text NOT NULL,
	"summary" text NOT NULL,
	"evidence" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"risks" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"options" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"related_delegation_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"related_pr_url" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"decision_note" text,
	"decided_option" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL,
	"decided_at" bigint
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "commander_approvals" ADD CONSTRAINT "commander_approvals_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "commander_approvals_status_idx" ON "commander_approvals" USING btree ("status","created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "commander_approvals_session_idx" ON "commander_approvals" USING btree ("session_id","created_at");
