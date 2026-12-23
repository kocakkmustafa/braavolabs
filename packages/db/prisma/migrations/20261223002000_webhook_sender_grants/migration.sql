-- Schema batch 5 (OTO-09 b R1). Additive: one table, nothing reads it: e-mail stays refused by
-- the trigger origin gate. A row is the tenant's explicit consent, given by an OWNER or ADMIN,
-- that one sender may start one pipeline. It is NOT proof of the sender: a From line can be
-- forged, so the gate must also demand the sender's proof for every message before it looks here.
-- sender_hash is keyed (HMAC) with a server secret: a plain hash of an address can be guessed.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE webhook_sender_grants (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  pipeline_id TEXT NOT NULL,
  sender_hash TEXT NOT NULL CHECK (sender_hash ~ '^[0-9a-f]{64}$'),   -- keyed hash (HMAC) of the normalised address
  sender_sealed TEXT NULL CHECK (char_length(sender_sealed) BETWEEN 1 AND 2048),
  granted_by TEXT NOT NULL,
  granted_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  revoked_by TEXT NULL,
  revoked_at TIMESTAMPTZ(3) NULL,
  CONSTRAINT webhook_sender_grants_pkey PRIMARY KEY (id),
  -- Taking it back destroys the address.
  CONSTRAINT webhook_sender_grants_revoked CHECK (
    (revoked_at IS NULL) = (sender_sealed IS NOT NULL) AND (revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT webhook_sender_grants_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT webhook_sender_grants_pipeline_id_fkey FOREIGN KEY (pipeline_id)
    REFERENCES pipelines(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX webhook_sender_grants_live ON webhook_sender_grants(pipeline_id, sender_hash) WHERE revoked_at IS NULL;
CREATE INDEX webhook_sender_grants_pipeline_id_idx ON webhook_sender_grants(pipeline_id);
CREATE INDEX webhook_sender_grants_tenant_id_idx ON webhook_sender_grants(tenant_id);
ALTER TABLE webhook_sender_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON webhook_sender_grants USING (tenant_id = current_tenant_id());

CREATE FUNCTION guard_webhook_sender_grant() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'invalid sender grant'; END IF;
    PERFORM 1 FROM public.pipelines p JOIN public.companies c ON c.id = p.company_id
      WHERE p.id = NEW.pipeline_id AND c.tenant_id = NEW.tenant_id FOR KEY SHARE OF p;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid sender grant'; END IF;
    PERFORM 1 FROM public.users u
      WHERE u.id = NEW.granted_by AND u.tenant_id = NEW.tenant_id AND u.role IN ('OWNER','ADMIN');
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid sender grant'; END IF;
    NEW.granted_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_by IS NULL
     OR (to_jsonb(NEW) - ARRAY['revoked_at','revoked_by','sender_sealed']) IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['revoked_at','revoked_by','sender_sealed']) THEN
    RAISE EXCEPTION 'immutable sender grant';
  END IF;
  PERFORM 1 FROM public.users u WHERE u.id = NEW.revoked_by AND u.tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid sender grant'; END IF;
  NEW.revoked_at := clock_timestamp();
  NEW.sender_sealed := NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_webhook_sender_grant() FROM PUBLIC;
CREATE TRIGGER guard_webhook_sender_grant BEFORE INSERT OR UPDATE ON webhook_sender_grants
  FOR EACH ROW EXECUTE FUNCTION guard_webhook_sender_grant();
CREATE TRIGGER retain_webhook_sender_grant BEFORE DELETE ON webhook_sender_grants
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('pipelines', 'pipeline_id');
COMMIT;
