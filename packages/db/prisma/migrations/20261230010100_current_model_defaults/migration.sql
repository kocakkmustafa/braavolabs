-- The default model of a new agent and of a new provider setting named a model its provider has retired (2026-06-15).
-- New default: the provider's recommended replacement, the same name as CLAUDE_MODEL in packages/api/src/config/env.ts.
-- Source, read 2026-12-30: https://platform.claude.com/docs/en/about-claude/model-deprecations
-- Existing rows are not touched: a stored model may be a person's own choice.
-- Locks: ACCESS EXCLUSIVE on one table at a time for a moment, catalogue only. Way back: SET DEFAULT with the old name.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE user_ai_configs ALTER COLUMN model SET DEFAULT 'claude-sonnet-5-5';
COMMIT;
BEGIN;
ALTER TABLE agents ALTER COLUMN model SET DEFAULT 'claude-sonnet-5-5';
COMMIT;
