-- Schema batch 6 (EK1-06). Additive. The lasting key of a phone installation: it signs calls of the app and nothing
-- else. Vouched for once by the paired phone key (device_credentials), bound to one login
-- (push_session), final once revoked. Read by the API only while a caller identity switch is on.
-- Rights of the pairing executor come from packages/db/scripts/phone-installation-grants.sql, run
-- AFTER an API whose pairing-bootstrap.ts allows them.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE phone_installations (
  installation_id UUID NOT NULL,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  key_id UUID NOT NULL,
  public_key TEXT NOT NULL CHECK (public_key ~ '^04[0-9a-f]{128}$'),
  device_key TEXT NOT NULL,
  push_session TEXT NOT NULL CHECK (char_length(push_session) BETWEEN 1 AND 128),
  enrolled_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  revoked_at TIMESTAMPTZ(3) NULL,
  CONSTRAINT phone_installations_pkey PRIMARY KEY (installation_id),
  CONSTRAINT phone_installations_public_key_key UNIQUE (public_key),
  CONSTRAINT phone_installations_tenant_id_user_id_key_id_key UNIQUE (tenant_id, user_id, key_id),
  -- The paired key signs approvals; it is never its own lasting key.
  CONSTRAINT phone_installations_two_keys CHECK (public_key <> device_key),
  CONSTRAINT phone_installations_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT phone_installations_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT phone_installations_device_key_fkey FOREIGN KEY (device_key)
    REFERENCES device_credentials(public_key) ON DELETE CASCADE ON UPDATE NO ACTION
);
-- One live installation per login, also when two enrollments race.
CREATE UNIQUE INDEX phone_installations_live ON phone_installations (tenant_id, user_id, push_session)
  WHERE revoked_at IS NULL;
-- For the cascades and the revocation with the paired phone.
CREATE INDEX phone_installations_user_id_idx ON phone_installations(user_id);
CREATE INDEX phone_installations_device_key_idx ON phone_installations(device_key);
ALTER TABLE phone_installations ENABLE ROW LEVEL SECURITY;
-- Only the pairing executor writes a live row. The runtime role keeps its blanket table rights
-- (app-role-verify.sql expects them) and can only read and revoke here.
CREATE POLICY tenant_rls ON phone_installations USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id() AND (revoked_at IS NOT NULL OR current_user = 'aicos_pairing'));

-- Definer: it takes its locks in the order of an account closure (workspace, person, paired phone,
-- installation), which needs rights the pairing executor does not have. Every row it reads or
-- changes is bound to the workspace and person of the new row; the policy then checks that row.
CREATE FUNCTION guard_phone_installation() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.phone_installations'::regclass THEN RAISE EXCEPTION 'invalid phone installation'; END IF;
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.tenants t WHERE t.id = NEW.tenant_id FOR KEY SHARE;
    PERFORM 1 FROM public.users u WHERE u.id = NEW.user_id AND u.tenant_id = NEW.tenant_id FOR KEY SHARE;
    IF NOT FOUND OR NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'invalid phone installation'; END IF;
    -- Locked, so that a revocation of the paired phone is seen here or sees this row.
    PERFORM 1 FROM public.device_credentials d
      WHERE d.public_key = NEW.device_key AND d.tenant_id = NEW.tenant_id AND d.user_id = NEW.user_id
        AND d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'invalid phone installation'; END IF;
    -- A row that is already known, live or ended: the insert fails or is skipped, and must leave the
    -- live key of the login alone.
    IF EXISTS (SELECT FROM public.phone_installations p WHERE p.installation_id = NEW.installation_id OR p.public_key = NEW.public_key
        OR (p.tenant_id = NEW.tenant_id AND p.user_id = NEW.user_id AND p.key_id = NEW.key_id)) THEN RETURN NEW; END IF;
    -- A new key of a login replaces the one before.
    WITH ended AS (
      UPDATE public.phone_installations SET revoked_at = clock_timestamp()
        WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id AND push_session = NEW.push_session AND revoked_at IS NULL
        RETURNING installation_id
    )
    INSERT INTO public.activity_log (id, tenant_id, actor, action, resource, resource_id, details)
      SELECT gen_random_uuid()::text, NEW.tenant_id, NEW.user_id, 'phone_installation.revoked', 'phone_installation',
        installation_id::text, '{"reason":"replaced"}' FROM ended;
    NEW.enrolled_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(NEW) - 'revoked_at') IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at') THEN
    RAISE EXCEPTION 'immutable phone installation';
  END IF;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_phone_installation() FROM PUBLIC;
CREATE TRIGGER guard_phone_installation BEFORE INSERT OR UPDATE ON phone_installations
  FOR EACH ROW EXECUTE FUNCTION guard_phone_installation();
CREATE TRIGGER retain_phone_installation BEFORE DELETE ON phone_installations
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('users', 'user_id');

-- A revoked paired phone takes its installations along, whoever revokes it. Definer: revoking a
-- phone must not fail because a role lacks a right on this table.
CREATE FUNCTION end_phone_installations() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.device_credentials'::regclass OR TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'Invalid revocation source';
  END IF;
  WITH ended AS (
    UPDATE public.phone_installations SET revoked_at = clock_timestamp()
      WHERE device_key = NEW.public_key AND tenant_id = NEW.tenant_id AND user_id = NEW.user_id AND revoked_at IS NULL
      RETURNING installation_id
  )
  INSERT INTO public.activity_log (id, tenant_id, actor, action, resource, resource_id, details)
    SELECT gen_random_uuid()::text, NEW.tenant_id, NEW.user_id, 'phone_installation.revoked', 'phone_installation',
      installation_id::text, '{"reason":"paired phone revoked"}' FROM ended;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION end_phone_installations() FROM PUBLIC;
CREATE TRIGGER end_phone_installations AFTER UPDATE OF revoked_at ON device_credentials
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION end_phone_installations();

-- Grants per installation: the third kind.
-- squawk-ignore ban-drop-constraint
ALTER TABLE caller_model_grants DROP CONSTRAINT caller_model_grants_application_id_check;
ALTER TABLE caller_model_grants ADD CONSTRAINT caller_model_grants_application_id_check
  CHECK (application_id ~ '^(device|executor|phone):[A-Za-z0-9_:-]{1,200}$') NOT VALID;
CREATE OR REPLACE FUNCTION guard_caller_model_grant() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
    ELSIF left(NEW.application_id, 6) = 'phone:' THEN
      PERFORM 1 FROM public.phone_installations p
        WHERE p.tenant_id = NEW.tenant_id AND p.user_id = NEW.user_id
          AND p.installation_id::text = substr(NEW.application_id, 7) AND p.revoked_at IS NULL;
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
COMMIT;
