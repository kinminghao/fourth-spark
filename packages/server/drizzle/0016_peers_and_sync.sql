CREATE TABLE IF NOT EXISTS "peers" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"url" text NOT NULL,
	"auth_token" text NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"capabilities" jsonb,
	"last_seen_at" bigint,
	"last_sync_at" bigint,
	"created_at" bigint NOT NULL,
	"updated_at" bigint NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "peers_url_idx" ON "peers" USING btree ("url");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "sync_tombstones" (
	"entity_type" text NOT NULL,
	"entity_id" text NOT NULL,
	"deleted_at" bigint NOT NULL,
	"deleted_by_peer_id" text,
	CONSTRAINT "sync_tombstones_entity_type_entity_id_pk" PRIMARY KEY("entity_type","entity_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "sync_tombstones_deleted_at_idx" ON "sync_tombstones" USING btree ("deleted_at");
