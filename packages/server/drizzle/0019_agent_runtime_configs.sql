ALTER TABLE "custom_agents" ADD COLUMN IF NOT EXISTS "runtime_configs" jsonb DEFAULT '{}'::jsonb NOT NULL;
