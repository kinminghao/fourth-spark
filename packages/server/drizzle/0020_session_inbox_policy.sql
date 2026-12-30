ALTER TABLE "sessions" ADD COLUMN IF NOT EXISTS "inbox_notify_policy" text;

UPDATE "sessions" AS s
SET "inbox_notify_policy" = 'never'
FROM "task_delegations" AS td
LEFT JOIN "sessions" AS ps ON ps."id" = td."parent_session_id"
LEFT JOIN "custom_agents" AS ca ON ca."id" = ps."custom_agent_id"
WHERE td."child_session_id" = s."id"
  AND (td."parent_repo_id" = '__commander__' OR ca."role" = 'commander')
  AND s."inbox_notify_policy" IS NULL;

UPDATE "sessions" AS s
SET "inbox_notify_policy" = 'errors_only'
FROM "task_delegations" AS td
WHERE td."child_session_id" = s."id"
  AND s."inbox_notify_policy" IS NULL;

DELETE FROM "inbox_states" AS i
USING "sessions" AS s
WHERE i."session_id" = s."id"
  AND s."inbox_notify_policy" = 'never';
