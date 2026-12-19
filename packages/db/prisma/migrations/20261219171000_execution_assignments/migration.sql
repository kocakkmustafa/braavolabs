SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE execution_assignments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL REFERENCES run_steps(id) ON DELETE CASCADE,
  attempt TIMESTAMP(3) NOT NULL,
  session_id UUID NOT NULL,
  revision BIGINT NOT NULL,
  computer_id UUID NOT NULL,
  connection_id UUID NOT NULL,
  sequence INTEGER NOT NULL DEFAULT 0,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  ended BOOLEAN NOT NULL DEFAULT false,
  UNIQUE(step_id, attempt)
);
ALTER TABLE execution_assignments ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON execution_assignments USING (tenant_id = current_tenant_id());
COMMIT;
