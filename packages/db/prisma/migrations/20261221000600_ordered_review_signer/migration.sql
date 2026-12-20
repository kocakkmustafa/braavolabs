-- Schema batch (EKP-08). Additive only.
-- The runtime role cannot read pairing_sessions or pairing_intents (pairing
-- executor only), and the pairing executor cannot read the ordered-review
-- tables. This read-only definer returns the reviewer's one live signing key
-- for (tenant, user, device, key) inside the caller's tenant transaction, and
-- share-locks the credential and both pairing sessions so a concurrent
-- revocation serializes with the decision. No row when anything is not live.
-- EXECUTE for the runtime role only: packages/db/scripts/app-role-setup.sql.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE FUNCTION public.lock_ordered_review_signer(p_tenant text, p_user text, p_device text, p_key text)
RETURNS TABLE(public_key text, session_id text, device_id text, key_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
#variable_conflict use_column
DECLARE
  stamp timestamptz := clock_timestamp();
BEGIN
  IF p_tenant IS NULL OR public.current_tenant_id() IS DISTINCT FROM p_tenant THEN RETURN; END IF;
  RETURN QUERY
  SELECT d.public_key, d.session_id, d.device_id, d.key_id
  FROM public.device_credentials d
  JOIN public.pairing_sessions o ON o.id = d.session_id AND o.tenant_id = p_tenant AND o.user_id = p_user
  JOIN public.pairing_sessions f ON f.id = d.phone_session AND f.tenant_id = p_tenant AND f.user_id = p_user
  JOIN public.pairing_intents i ON i.id = d.delegation_id AND i.tenant_id = p_tenant AND i.user_id = p_user
    AND i.session_id = d.session_id AND i.phone_session = d.phone_session AND i.public_key = d.public_key
    AND i.device_id = d.device_id AND i.key_id = d.key_id AND i.challenge_hash = d.challenge_hash
  WHERE d.tenant_id = p_tenant AND d.user_id = p_user AND d.device_id = p_device AND d.key_id = p_key
    AND d.session_id <> d.phone_session AND d.revoked_at IS NULL AND d.enrolled_at <= stamp
    AND o.side = 'owner' AND f.side = 'phone' AND o.revoked_at IS NULL AND f.revoked_at IS NULL
    AND o.authenticated_at <= stamp AND f.authenticated_at <= stamp
    AND o.expires_at > stamp AND f.expires_at > stamp
    AND i.decision = 'APPROVE' AND i.claimed_at <= stamp
  FOR SHARE OF d, o, f;
END;
$$;
REVOKE ALL ON FUNCTION public.lock_ordered_review_signer(text,text,text,text) FROM PUBLIC;
COMMIT;
