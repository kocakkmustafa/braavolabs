-- Schema batch 5 (EK1-06). Additive: one table, nothing reads it yet. Which model a person's
-- own installation (phone, desktop, CLI) may use. No row = refused, once the policy is mounted.
-- voice NULL matches a request without a voice only; it is not "every voice".
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE caller_model_grants (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  application_id TEXT NOT NULL CHECK (application_id ~ '^(device|executor):[A-Za-z0-9_:-]{1,200}$'),
  operation TEXT NOT NULL CHECK (char_length(operation) BETWEEN 1 AND 128),
  provider TEXT NOT NULL CHECK (char_length(provider) BETWEEN 1 AND 64),
  model TEXT NOT NULL CHECK (char_length(model) BETWEEN 1 AND 256),
  voice TEXT NULL CHECK (char_length(voice) BETWEEN 1 AND 256),
  granted_by TEXT NOT NULL,
  granted_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  revoked_by TEXT NULL,
  revoked_at TIMESTAMPTZ(3) NULL,
  CONSTRAINT caller_model_grants_pkey PRIMARY KEY (id),
  CONSTRAINT caller_model_grants_revoked CHECK ((revoked_at IS NULL) = (revoked_by IS NULL)),
  CONSTRAINT caller_model_grants_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT caller_model_grants_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
-- One live grant per exact target. Also serves the policy read and the list per application.
CREATE UNIQUE INDEX caller_model_grants_live ON caller_model_grants
  (tenant_id, user_id, application_id, operation, provider, model, voice) NULLS NOT DISTINCT
  WHERE revoked_at IS NULL;
-- For the cascade from users.
CREATE INDEX caller_model_grants_user_id_idx ON caller_model_grants(user_id);
ALTER TABLE caller_model_grants ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON caller_model_grants USING (tenant_id = current_tenant_id());

CREATE FUNCTION guard_caller_model_grant() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.users u WHERE u.id = NEW.user_id AND u.tenant_id = NEW.tenant_id;
    IF NOT FOUND OR NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'invalid caller grant'; END IF;
    PERFORM 1 FROM public.users u WHERE u.id = NEW.granted_by AND u.tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid caller grant'; END IF;
    -- The installation must be a live one of this user. RLS hides another tenant's.
    IF left(NEW.application_id, 7) = 'device:' THEN
      PERFORM 1 FROM public.device_credentials d
        WHERE d.tenant_id = NEW.tenant_id AND d.user_id = NEW.user_id
          AND d.device_id = substr(NEW.application_id, 8) AND d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL;
    ELSE
      PERFORM 1 FROM public.executor_credentials e
        WHERE e.tenant_id = NEW.tenant_id AND e.user_id = NEW.user_id
          AND e.computer_id::text = substr(NEW.application_id, 10) AND e.revoked_at IS NULL;
    END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid caller grant'; END IF;
    NEW.granted_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(NEW) - ARRAY['revoked_at','revoked_by']) IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['revoked_at','revoked_by']) THEN
    RAISE EXCEPTION 'immutable caller grant';
  END IF;
  PERFORM 1 FROM public.users u WHERE u.id = NEW.revoked_by AND u.tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid caller grant'; END IF;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_caller_model_grant() FROM PUBLIC;
CREATE TRIGGER guard_caller_model_grant BEFORE INSERT OR UPDATE ON caller_model_grants
  FOR EACH ROW EXECUTE FUNCTION guard_caller_model_grant();
CREATE TRIGGER retain_caller_model_grant BEFORE DELETE ON caller_model_grants
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('users', 'user_id');
COMMIT;
