-- No import of tenant credentials. Rejoining creates a new membership.
CREATE UNIQUE INDEX company_members_tenant_id_id_key ON company_members(tenant_id, id);
CREATE TABLE member_provider_keys (
  tenant_id TEXT NOT NULL,
  membership_id TEXT NOT NULL,
  provider "AIProvider" NOT NULL,
  ciphertext TEXT NOT NULL CHECK (ciphertext LIKE 'v4:%'),
  PRIMARY KEY (tenant_id, membership_id, provider),
  FOREIGN KEY (tenant_id, membership_id) REFERENCES company_members(tenant_id, id)
    ON DELETE CASCADE ON UPDATE NO ACTION
);
ALTER TABLE member_provider_keys ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON member_provider_keys
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
