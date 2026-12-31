ALTER TABLE "task_delegations" ADD COLUMN IF NOT EXISTS "wake_mode" text NOT NULL DEFAULT 'auto';--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "delegation_outputs" (
	"delegation_id" text PRIMARY KEY NOT NULL,
	"full_markdown" text NOT NULL,
	"sections" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"total_chars" integer DEFAULT 0 NOT NULL,
	"updated_at" bigint NOT NULL
);--> statement-breakpoint
DO $$ BEGIN
 ALTER TABLE "delegation_outputs" ADD CONSTRAINT "delegation_outputs_delegation_id_task_delegations_id_fk" FOREIGN KEY ("delegation_id") REFERENCES "public"."task_delegations"("id") ON DELETE cascade ON UPDATE no action;
EXCEPTION
 WHEN duplicate_object THEN null;
END $$;
