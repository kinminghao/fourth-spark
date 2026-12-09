CREATE TABLE IF NOT EXISTS "inbox_states" (
	"item_key" text PRIMARY KEY NOT NULL,
	"item_type" text DEFAULT 'session' NOT NULL,
	"repo_id" text NOT NULL,
	"session_id" text,
	"triage_status" text DEFAULT 'inbox' NOT NULL,
	"event_type" text DEFAULT 'completed' NOT NULL,
	"preview_text" text DEFAULT '' NOT NULL,
	"snoozed_until" bigint,
	"read_at" bigint,
	"archived_at" bigint,
	"last_event_at" bigint NOT NULL,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
ALTER TABLE "inbox_states" ADD CONSTRAINT "inbox_states_repo_id_repos_id_fk" FOREIGN KEY ("repo_id") REFERENCES "public"."repos"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "inbox_states" ADD CONSTRAINT "inbox_states_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_states_triage_idx" ON "inbox_states" USING btree ("triage_status","last_event_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_states_repo_idx" ON "inbox_states" USING btree ("repo_id","triage_status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_states_session_idx" ON "inbox_states" USING btree ("session_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "inbox_states_snoozed_idx" ON "inbox_states" USING btree ("snoozed_until");
