DO $$
BEGIN
  CREATE EXTENSION IF NOT EXISTS pg_trgm;
EXCEPTION
  WHEN insufficient_privilege OR feature_not_supported THEN
    RAISE NOTICE 'pg_trgm extension unavailable; skipping trigram search indexes';
END
$$;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_trgm') THEN
    CREATE INDEX IF NOT EXISTS "issues_title_trgm_idx" ON "issues" USING gin ("title" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "issues_body_trgm_idx" ON "issues" USING gin ("body" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "issue_comments_body_trgm_idx" ON "issue_comments" USING gin ("body" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "pull_requests_title_trgm_idx" ON "pull_requests" USING gin ("title" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "pull_requests_body_trgm_idx" ON "pull_requests" USING gin ("body" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "sessions_title_trgm_idx" ON "sessions" USING gin ("title" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "parts_text_trgm_idx" ON "parts" USING gin ((COALESCE("data"->>'text', "data"->>'content', '')) gin_trgm_ops) WHERE "type" = 'text';
    CREATE INDEX IF NOT EXISTS "todos_content_trgm_idx" ON "todos" USING gin ("content" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "agent_memories_content_trgm_idx" ON "agent_memories" USING gin ("content" gin_trgm_ops);
    CREATE INDEX IF NOT EXISTS "scheduled_tasks_search_trgm_idx" ON "scheduled_tasks" USING gin (("name" || ' ' || "description" || ' ' || "prompt") gin_trgm_ops);
  END IF;
END
$$;
