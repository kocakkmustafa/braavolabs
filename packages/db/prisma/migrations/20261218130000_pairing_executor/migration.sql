SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER POLICY tenant_rls ON users USING (
  tenant_id = current_tenant_id() OR (current_user <> 'aicos_pairing' AND current_tenant_id() IS NULL)
);
-- No login creation here. Only the separately provisioned executor can
-- write these facts, always under transaction-local tenant scope.
ALTER POLICY tenant_rls ON pairing_sessions USING
  (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());
ALTER POLICY tenant_rls ON pairing_intents USING
  (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());
ALTER POLICY tenant_rls ON pairing_receipts USING
  (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());
-- The enrollment trigger has already consumed the challenge. The nested
-- intent transition must lock it again. The monotone UPDATE trigger still
-- rejects any change to a consumed row.
ALTER POLICY challenge_use ON pairing_challenges USING
  (tenant_id = current_tenant_id() AND (consumed_at IS NULL OR
    (current_user = 'aicos_pairing' AND pg_trigger_depth() = 2)));
CREATE POLICY credential_delegate ON device_credentials FOR INSERT WITH CHECK
  (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id()
   AND pg_trigger_depth() = 1 AND delegation_id IS NOT NULL
   AND revoked_at IS NULL AND enrolled_at IS NULL);

-- Never grant password UPDATE to the executor. All credential changes,
-- including a reset while pairing is disabled, retire both sides atomically.
CREATE FUNCTION retire_on_password_change() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.users'::regclass OR TG_OP <> 'UPDATE' THEN
    RAISE EXCEPTION 'Invalid retirement source';
  END IF;
  UPDATE public.pairing_sessions SET revoked_at = clock_timestamp()
    WHERE tenant_id = OLD.tenant_id AND user_id = OLD.id AND revoked_at IS NULL;
  IF FOUND THEN
    INSERT INTO public.activity_log (id,tenant_id,actor,action,resource)
      VALUES (gen_random_uuid()::text,OLD.tenant_id,OLD.id,'pairing.retired','device_pairing');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION retire_on_password_change() FROM PUBLIC;
CREATE CONSTRAINT TRIGGER retire_password_sessions AFTER UPDATE ON users
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW WHEN (NEW.password_hash IS DISTINCT FROM OLD.password_hash
    OR (OLD.email_verified_at IS NOT NULL AND NEW.email_verified_at IS NULL) OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id)
  EXECUTE FUNCTION retire_on_password_change();
COMMIT;
