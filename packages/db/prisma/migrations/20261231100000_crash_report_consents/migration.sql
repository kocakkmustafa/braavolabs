-- The choice of an account to send crash reports. Additive: one new table, nothing existing changes, and an older server
-- never touches it. A row is a yes, no row is a no; so every account starts with no, and taking the yes back deletes the row.
-- A table of its own and not a column of users: a change of that row ends the stored permissions of the person
-- (docs/sign-in-security.md), and this choice must not.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE crash_report_consents (
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  granted_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT crash_report_consents_pkey PRIMARY KEY (user_id),
  CONSTRAINT crash_report_consents_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT crash_report_consents_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX crash_report_consents_tenant_id_idx ON crash_report_consents(tenant_id);
ALTER TABLE crash_report_consents ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON crash_report_consents USING (rls_open() OR tenant_id = current_tenant_id());
COMMIT;
