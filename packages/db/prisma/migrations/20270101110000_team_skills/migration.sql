-- Skill texts a company shares with its members (EKP-12). Additive: one new table, nothing existing changes, and an older
-- server never touches it. One row per company and name: sharing a text again replaces it and raises `version`.
-- A person who leaves takes nothing along: the text stays with the company, without their name.
-- Way back, as the owner: DROP TABLE team_skills (the shared texts are lost with it).
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE team_skills (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  name TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  description TEXT NOT NULL,
  content TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  author_id TEXT,
  shared_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT team_skills_pkey PRIMARY KEY (id),
  CONSTRAINT team_skills_size_check CHECK (version > 0 AND octet_length(content) BETWEEN 1 AND 65536),
  CONSTRAINT team_skills_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT team_skills_company_id_fkey FOREIGN KEY (company_id)
    REFERENCES companies(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT team_skills_author_id_fkey FOREIGN KEY (author_id)
    REFERENCES users(id) ON DELETE SET NULL ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX team_skills_company_id_name_key ON team_skills(company_id, name);
CREATE INDEX team_skills_tenant_id_idx ON team_skills(tenant_id);
CREATE INDEX team_skills_author_id_idx ON team_skills(author_id);
ALTER TABLE team_skills ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON team_skills USING (rls_open() OR tenant_id = current_tenant_id());
COMMIT;
