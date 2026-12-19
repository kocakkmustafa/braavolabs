SET lock_timeout = '3s';
SET statement_timeout = '30s';
ALTER TABLE "companies"
  ADD COLUMN IF NOT EXISTS "team_approval_floor" "AgentAutonomy",
  ADD COLUMN IF NOT EXISTS "team_approval_revision" TEXT;
RESET statement_timeout;
RESET lock_timeout;
