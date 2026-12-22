-- Schema batch 4 (OTO-09 b R2, ENT-07). Additive only: one table, no copy of data.
-- Webhook source grants and provider signature credentials, today inside
-- companies.config where every reader of the row gets them. Here a revoke or a
-- rotation raises an epoch that running work can compare. Values written before
-- the code change stay in companies.config: a grant there is plaintext and SQL
-- cannot seal it, so the consumer moves each entry when it switches over. Until
-- then nothing reads this table.
-- The email sender consent (R1) is not built: open founder question.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE webhook_credentials (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('intake_source','provider_signature')),
  -- A source or provider name; for a provider also per event ('stripe:invoice.paid').
  slot TEXT NOT NULL CHECK (slot ~ '^[a-z]{1,32}(:[^[:cntrl:]]{1,100})?$'),
  sealed TEXT CHECK (char_length(sealed) BETWEEN 1 AND 8192),
  epoch BIGINT NOT NULL DEFAULT 1 CHECK (epoch > 0),
  set_by TEXT NOT NULL,
  set_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  revoked_by TEXT,
  revoked_at TIMESTAMPTZ(3),
  CONSTRAINT webhook_credentials_pkey PRIMARY KEY (id),
  -- A revoke destroys the value.
  CONSTRAINT webhook_credentials_revoked_check
    CHECK ((revoked_at IS NULL) = (sealed IS NOT NULL) AND (revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT webhook_credentials_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT webhook_credentials_company_id_fkey FOREIGN KEY (company_id)
    REFERENCES companies(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX webhook_credentials_company_id_kind_slot_key ON webhook_credentials(company_id, kind, slot);
CREATE INDEX webhook_credentials_tenant_id_idx ON webhook_credentials(tenant_id);
ALTER TABLE webhook_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON webhook_credentials USING (tenant_id = current_tenant_id());

-- One row per slot for the life of the company. Every set, rotation and revoke
-- raises the epoch by one, in the database, whatever the caller sends.
CREATE FUNCTION guard_webhook_credential() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL OR NEW.sealed IS NULL THEN RAISE EXCEPTION 'a new webhook credential is live'; END IF;
    PERFORM 1 FROM public.companies WHERE id = NEW.company_id AND tenant_id = NEW.tenant_id FOR KEY SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown webhook credential company'; END IF;
    NEW.epoch := 1;
    NEW.set_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.kind, NEW.slot)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.company_id, OLD.kind, OLD.slot) THEN
    RAISE EXCEPTION 'immutable webhook credential key';
  END IF;
  IF NEW.sealed IS NULL THEN
    IF OLD.sealed IS NULL OR NEW.revoked_by IS NULL OR (NEW.set_by, NEW.set_at) IS DISTINCT FROM (OLD.set_by, OLD.set_at) THEN
      RAISE EXCEPTION 'invalid webhook credential revoke';
    END IF;
    NEW.revoked_at := clock_timestamp();
  ELSE
    IF NEW.sealed IS NOT DISTINCT FROM OLD.sealed THEN RAISE EXCEPTION 'webhook credential unchanged'; END IF;
    NEW.set_at := clock_timestamp();
    NEW.revoked_at := NULL;
    NEW.revoked_by := NULL;
  END IF;
  NEW.epoch := OLD.epoch + 1;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_webhook_credential() FROM PUBLIC;
CREATE TRIGGER guard_webhook_credential BEFORE INSERT OR UPDATE ON webhook_credentials
  FOR EACH ROW EXECUTE FUNCTION guard_webhook_credential();
-- A deleted and recreated row would start at epoch 1 again.
CREATE TRIGGER retain_webhook_credential BEFORE DELETE ON webhook_credentials
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('companies', 'company_id');
COMMIT;
