SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE run_tool_completions (
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  attempt TIMESTAMPTZ(3) NOT NULL,
  tool TEXT NOT NULL,
  outcome TEXT CHECK (outcome IN ('success','failure')),
  sequence BIGINT CHECK (sequence > 0),
  consecutive BIGINT CHECK (consecutive BETWEEN 0 AND sequence),
  reason TEXT CHECK (reason = 'repeated_tool'),
  owner TEXT,
  claimed BOOLEAN NOT NULL DEFAULT false,
  resumed BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, run_id, event_id),
  CHECK ((sequence IS NULL) = (outcome IS NULL) AND (sequence IS NULL) = (consecutive IS NULL)),
  CHECK ((reason IS NULL AND owner IS NULL AND NOT claimed AND NOT resumed)
      OR (reason IS NOT NULL AND owner IS NOT NULL AND sequence IS NOT NULL))
);
CREATE UNIQUE INDEX run_tool_completions_tenant_id_run_id_sequence_key
  ON run_tool_completions(tenant_id, run_id, sequence);
ALTER TABLE run_tool_completions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON run_tool_completions USING (tenant_id = current_tenant_id());
COMMIT;
