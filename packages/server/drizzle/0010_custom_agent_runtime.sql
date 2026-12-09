ALTER TABLE "custom_agents" ADD COLUMN IF NOT EXISTS "runtime_type" text;
--> statement-breakpoint
ALTER TABLE "custom_agents" ADD COLUMN IF NOT EXISTS "mode" text;
