SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- BRA-428 G21 executor contract. Additive only.
CREATE TABLE executor_credentials (
  computer_id UUID PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL UNIQUE CHECK (public_key ~ '^04[0-9a-f]{128}$'),
  enrolled_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ(3),
  UNIQUE(tenant_id, user_id, key_id)
);
ALTER TABLE executor_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON executor_credentials USING (tenant_id = current_tenant_id());

-- One effect per assignment, one settlement per effect.
CREATE TABLE execution_effects (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  assignment_id UUID NOT NULL UNIQUE REFERENCES execution_assignments(id) ON DELETE CASCADE,
  effect_hash TEXT NOT NULL CHECK (effect_hash ~ '^[0-9a-f]{64}$'),
  dispatched_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  settled_at TIMESTAMPTZ(3),
  outcome TEXT CHECK (outcome IN ('succeeded', 'failed')),
  result_hash TEXT CHECK (result_hash ~ '^[0-9a-f]{64}$'),
  CHECK ((settled_at IS NULL) = (outcome IS NULL) AND (settled_at IS NULL) = (result_hash IS NULL))
);
ALTER TABLE execution_effects ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON execution_effects USING (tenant_id = current_tenant_id());
COMMIT;
