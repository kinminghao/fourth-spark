CREATE TABLE IF NOT EXISTS "commander_repo_profiles" (
	"repo_key" text PRIMARY KEY NOT NULL,
	"display_name" text NOT NULL,
	"git_url" text,
	"domain_group" text DEFAULT 'uncategorized' NOT NULL,
	"summary_one_liner" text,
	"structured_data" jsonb,
	"profile_markdown" text,
	"human_notes" text DEFAULT '' NOT NULL,
	"pinned_fields" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" text DEFAULT 'empty' NOT NULL,
	"analyzed_commit_sha" text,
	"analyzed_branch" text,
	"analyzed_peer_id" text,
	"analyzed_at" bigint,
	"last_delegation_id" text,
	"last_error" text,
	"updated_by_peer_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "commander_repo_profiles_domain_idx" ON "commander_repo_profiles" USING btree ("domain_group","updated_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "commander_repo_profiles_status_idx" ON "commander_repo_profiles" USING btree ("status");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "commander_config" (
	"id" text PRIMARY KEY NOT NULL,
	"agent_id" text,
	"repo_scope" jsonb DEFAULT '{"mode":"all"}'::jsonb NOT NULL,
	"routing_policy" jsonb DEFAULT '{"byRiskLevel":{},"fallbackOrder":["antigravity","claude-code","codex","opencode"],"maxConcurrencyPerNode":4}'::jsonb NOT NULL,
	"governance_policy" jsonb DEFAULT '{"defaultMaxRounds":3,"requirePlanApprovalForL3":true,"globalRedlines":[]}'::jsonb NOT NULL,
	"updated_by_peer_id" text,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "commander_config" ADD CONSTRAINT "commander_config_agent_id_custom_agents_id_fk" FOREIGN KEY ("agent_id") REFERENCES "public"."custom_agents"("id") ON DELETE set null ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
