-- GUV-01: the second step of a sign-in (docs/sign-in-security.md). Additive: two new tables, nothing existing changes.
-- Read and written by the API only while SECOND_STEP_SIGN_IN is on. The secret is encrypted by the application with the
-- key of the workspace, recovery codes are digests.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE second_steps (
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  secret TEXT NOT NULL,
  -- Null until the first correct code: such a row asks nobody for anything.
  confirmed_at TIMESTAMPTZ(3) NULL,
  -- The time step of the last accepted code. Only a later one is accepted.
  -- It is the number of half minutes since 1970: 32 bits last until the year 4011.
  -- squawk-ignore prefer-bigint-over-int
  last_step INTEGER NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT second_steps_pkey PRIMARY KEY (user_id),
  CONSTRAINT second_steps_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT second_steps_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX second_steps_tenant_id_idx ON second_steps(tenant_id);

CREATE TABLE second_step_recovery_codes (
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  used_at TIMESTAMPTZ(3) NULL,
  CONSTRAINT second_step_recovery_codes_pkey PRIMARY KEY (user_id, digest),
  -- They go with the second step they belong to.
  CONSTRAINT second_step_recovery_codes_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES second_steps(user_id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT second_step_recovery_codes_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX second_step_recovery_codes_tenant_id_idx ON second_step_recovery_codes(tenant_id);

ALTER TABLE second_steps ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON second_steps USING (rls_open() OR tenant_id = current_tenant_id());
ALTER TABLE second_step_recovery_codes ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON second_step_recovery_codes USING (rls_open() OR tenant_id = current_tenant_id());
COMMIT;
