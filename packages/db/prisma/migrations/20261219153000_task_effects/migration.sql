SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE task_effects (
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  effect_key TEXT NOT NULL,
  completed BOOLEAN NOT NULL DEFAULT false,
  PRIMARY KEY (tenant_id, run_id, effect_key)
);
CREATE INDEX task_effects_run_id_idx ON task_effects(run_id);
ALTER TABLE task_effects ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON task_effects USING (tenant_id = current_tenant_id());
COMMIT;
