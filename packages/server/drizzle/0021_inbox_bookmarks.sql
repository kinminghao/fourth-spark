ALTER TABLE "inbox_states" ADD COLUMN IF NOT EXISTS "bookmarked_at" bigint;
CREATE INDEX IF NOT EXISTS "inbox_states_bookmarked_idx" ON "inbox_states" USING btree ("bookmarked_at");
