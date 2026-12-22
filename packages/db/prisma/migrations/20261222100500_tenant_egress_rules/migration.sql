-- Schema batch 4 (ONY-09). Additive only: one table, no backfill.
-- One row = one destination a tenant OWNER approved for guarded outbound calls,
-- kept apart from the config row that names the destination, so whoever edits
-- that row cannot widen its own egress. An approval never moves: a changed
-- destination is a new row. Nothing reads the table yet and EGRESS_RULES_ENFORCE
-- stays OFF. Existing destinations are NOT copied in: an automatic backfill would
-- approve what nobody reviewed. Private and loopback hosts are outside this
-- table, and so are research page reads (own decision before the flag).
-- No system-scope read: background work must run inside its tenant.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE tenant_egress_rules (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  purpose TEXT NOT NULL CHECK (purpose IN ('llm','sso','external','connector','voice','integration')),
  -- https, lower case, a dotted name whose last label starts with a letter: no
  -- port, path, user info, single-label host or IP literal.
  origin TEXT NOT NULL CHECK (char_length(origin) <= 255
    AND origin ~ '^https://([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]([a-z0-9-]{0,61}[a-z0-9])?$'),
  path_prefix TEXT NOT NULL CHECK (char_length(path_prefix) <= 512
    AND path_prefix ~ '^/[^?#\\[:space:][:cntrl:]]*$'
    AND path_prefix !~* '%(2f|5c|2e)'
    AND path_prefix !~ '/\.{1,2}(/|$)'),
  methods TEXT[] NOT NULL CHECK (array_ndims(methods) = 1 AND cardinality(methods) BETWEEN 1 AND 2
    AND methods <@ ARRAY['GET','POST']),
  approved_by TEXT NOT NULL,
  approved_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ(3),
  revoked_by TEXT,
  CONSTRAINT tenant_egress_rules_pkey PRIMARY KEY (id),
  CONSTRAINT tenant_egress_rules_revoked_check CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT tenant_egress_rules_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
-- Also serves the request-time read of one tenant's live rows. Partial: Prisma
-- cannot model it and does not see it in the drift check.
CREATE UNIQUE INDEX tenant_egress_rules_live_key
  ON tenant_egress_rules(tenant_id, purpose, origin, path_prefix) WHERE revoked_at IS NULL;
CREATE INDEX tenant_egress_rules_tenant_id_approved_at_idx ON tenant_egress_rules(tenant_id, approved_at);
ALTER TABLE tenant_egress_rules ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON tenant_egress_rules USING (tenant_id = current_tenant_id());

-- Runs under the caller's RLS, so a user of another tenant is invisible and
-- refused. approved_by and revoked_by carry no foreign key: the record outlives
-- the person. Both dates are database time.
CREATE FUNCTION guard_tenant_egress_rule() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.revoked_by IS NOT NULL THEN RAISE EXCEPTION 'a new egress rule is live'; END IF;
    PERFORM 1 FROM public.users WHERE id = NEW.approved_by AND tenant_id = NEW.tenant_id AND role = 'OWNER' FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'egress rules are approved by a tenant owner'; END IF;
    NEW.approved_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL OR NEW.revoked_by IS NULL
     OR (to_jsonb(NEW) - ARRAY['revoked_at','revoked_by']) IS DISTINCT FROM (to_jsonb(OLD) - ARRAY['revoked_at','revoked_by']) THEN
    RAISE EXCEPTION 'immutable egress rule';
  END IF;
  PERFORM 1 FROM public.users WHERE id = NEW.revoked_by AND tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'unknown egress rule revoker'; END IF;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_tenant_egress_rule() FROM PUBLIC;
CREATE TRIGGER guard_tenant_egress_rule BEFORE INSERT OR UPDATE ON tenant_egress_rules
  FOR EACH ROW EXECUTE FUNCTION guard_tenant_egress_rule();
-- No delete while the tenant exists; the tenant cascade still works.
CREATE TRIGGER retain_tenant_egress_rule BEFORE DELETE ON tenant_egress_rules
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row();
COMMIT;
