-- Schema batch 2 (MOB-12). Additive only.
-- A Watch key enrolled through a live phone pairing, a short single-use grant
-- per (paired approval, Watch key), and the immutable Watch decision record.
-- The pairing executor (aicos_pairing) enrols, issues and revokes; only the
-- consume_watch_grant definer spends a grant and writes a decision. The runtime
-- role reads decisions (receipt readback) and nothing else here.
-- Grants: packages/db/scripts/paired-delivery-grants.sql (EXECUTE) and
-- watch-decision-grants.sql (tables; run once pairing-bootstrap allows them). The
-- runtime role keeps its blanket table grant (app-role-verify expects it): the
-- key and grant policies admit aicos_pairing only, and decisions are written by
-- the definer alone (guard trigger), so aicos_app can only read decisions.
-- Not here: applying the decision to approvals (guard_paired_decision lets only
-- the signed paired decision definer decide a p16_ approval).
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE watch_credentials (
  public_key TEXT NOT NULL CHECK (public_key ~ '^04[0-9a-f]{128}$'),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  phone_public_key TEXT NOT NULL,
  phone_session TEXT NOT NULL,
  device_id TEXT NOT NULL CHECK (device_id ~ '^watch:[a-f0-9]{32}$'),
  key_id TEXT NOT NULL CHECK (key_id ~ '^wkey:[a-f0-9]{32}$'),
  enrolled_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  valid_until TIMESTAMPTZ(3) NOT NULL,
  revoked_at TIMESTAMPTZ(3),
  CONSTRAINT watch_credentials_pkey PRIMARY KEY (public_key),
  CONSTRAINT watch_credentials_user_id_tenant_id_key_id_key UNIQUE (user_id, tenant_id, key_id),
  CONSTRAINT watch_credentials_not_phone_key CHECK (public_key <> phone_public_key),
  CONSTRAINT watch_credentials_validity CHECK (valid_until > enrolled_at AND valid_until <= enrolled_at + interval '30 days'),
  CONSTRAINT watch_credentials_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT watch_credentials_phone_public_key_fkey FOREIGN KEY (phone_public_key)
    REFERENCES device_credentials(public_key) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX watch_credentials_phone_public_key_idx ON watch_credentials(phone_public_key);

CREATE TABLE watch_decision_grants (
  grant_id TEXT NOT NULL CHECK (grant_id ~ '^wg1_[0-9a-f-]{36}$'),
  tenant_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  watch_public_key TEXT NOT NULL,
  action_hash TEXT NOT NULL CHECK (action_hash ~ '^v1:[a-f0-9]{64}$'),
  nonce TEXT NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{32}$'),
  issued_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  expires_at TIMESTAMPTZ(3) NOT NULL,
  revoked_at TIMESTAMPTZ(3),
  consumed_at TIMESTAMPTZ(3),
  CONSTRAINT watch_decision_grants_pkey PRIMARY KEY (grant_id),
  CONSTRAINT watch_decision_grants_window CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '120 seconds'),
  CONSTRAINT watch_decision_grants_approval_id_fkey FOREIGN KEY (approval_id)
    REFERENCES paired_approvals(approval_id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT watch_decision_grants_watch_public_key_fkey FOREIGN KEY (watch_public_key)
    REFERENCES watch_credentials(public_key) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX watch_decision_grants_watch_public_key_idx ON watch_decision_grants(watch_public_key);
-- One live grant per approval and Watch key (issuing a new one revokes the old).
CREATE UNIQUE INDEX watch_decision_grants_live_key ON watch_decision_grants(approval_id, watch_public_key)
  WHERE consumed_at IS NULL AND revoked_at IS NULL;

CREATE TABLE watch_decisions (
  receipt_id TEXT NOT NULL CHECK (receipt_id ~ '^wr1_[0-9a-f-]{36}$'),
  tenant_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  approval_id TEXT NOT NULL,
  action_hash TEXT NOT NULL CHECK (action_hash ~ '^v1:[a-f0-9]{64}$'),
  watch_key_id TEXT NOT NULL CHECK (watch_key_id ~ '^wkey:[a-f0-9]{32}$'),
  decision TEXT NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
  decided_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  signature TEXT NOT NULL CHECK (signature ~ '^[A-Za-z0-9_-]{86}$'),
  CONSTRAINT watch_decisions_pkey PRIMARY KEY (receipt_id),
  CONSTRAINT watch_decisions_grant_id_key UNIQUE (grant_id),
  -- One recorded Watch decision per paired approval (any Watch key).
  CONSTRAINT watch_decisions_approval_id_key UNIQUE (approval_id),
  CONSTRAINT watch_decisions_grant_id_fkey FOREIGN KEY (grant_id)
    REFERENCES watch_decision_grants(grant_id) ON DELETE CASCADE ON UPDATE NO ACTION
);

ALTER TABLE watch_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE watch_decision_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE watch_decisions ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON watch_credentials USING (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());
CREATE POLICY tenant_rls ON watch_decision_grants USING (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());
CREATE POLICY tenant_rls ON watch_decisions USING (tenant_id = current_tenant_id());

-- Enrolment: through the user's own live, enrolled phone key and its phone
-- session (both live); enrolled now, valid at most 30 days; only revocation
-- changes a row afterwards (one way).
-- Invoker: RLS hides another tenant's phone key (fail closed).
CREATE FUNCTION guard_watch_credential() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.device_credentials d
      WHERE d.public_key = NEW.phone_public_key AND d.tenant_id = NEW.tenant_id AND d.user_id = NEW.user_id
        AND d.phone_session = NEW.phone_session AND d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL
        AND EXISTS (SELECT FROM public.pairing_sessions f WHERE f.id = d.phone_session AND f.tenant_id = d.tenant_id
          AND f.user_id = d.user_id AND f.side = 'phone' AND f.revoked_at IS NULL AND f.expires_at > clock_timestamp())
      FOR SHARE OF d;
    IF NOT FOUND OR NEW.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'unverified watch enrolment'; END IF;
    NEW.enrolled_at := clock_timestamp();
    IF NEW.valid_until <= NEW.enrolled_at THEN RAISE EXCEPTION 'unverified watch enrolment'; END IF;
    RETURN NEW;
  END IF;
  IF OLD.revoked_at IS NOT NULL OR NEW.revoked_at IS NULL
     OR (to_jsonb(NEW) - 'revoked_at') IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at') THEN
    RAISE EXCEPTION 'immutable watch credential';
  END IF;
  NEW.revoked_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_watch_credential() FROM PUBLIC;
CREATE TRIGGER guard_watch_credential BEFORE INSERT OR UPDATE ON watch_credentials
  FOR EACH ROW EXECUTE FUNCTION guard_watch_credential();

-- Issue: for a live, still undecided paired approval addressed to the Watch
-- owner through the phone key and live phone session the Watch was enrolled
-- with, with its exact action hash; issued now,
-- never past the paired grant's own expiry. Afterwards only a one-way
-- revocation by the issuer, or the consume definer (table owner) stamping
-- consumed_at once.
CREATE FUNCTION guard_watch_decision_grant() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
DECLARE
  horizon timestamptz;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.issued_at := clock_timestamp();
    SELECT b.expires_at INTO horizon FROM public.paired_approvals b
      JOIN public.watch_credentials w ON w.public_key = NEW.watch_public_key AND w.tenant_id = b.tenant_id
        AND w.user_id = b.recipient_user_id AND w.phone_public_key = b.public_key
      JOIN public.device_credentials d ON d.public_key = w.phone_public_key AND d.tenant_id = b.tenant_id
        AND d.user_id = w.user_id AND d.phone_session = w.phone_session
      JOIN public.pairing_sessions f ON f.id = w.phone_session AND f.id = b.phone_session_id AND f.tenant_id = b.tenant_id
        AND f.user_id = w.user_id AND f.side = 'phone'
      WHERE b.approval_id = NEW.approval_id AND b.tenant_id = NEW.tenant_id AND b.action_hash = NEW.action_hash
        AND b.revoked_at IS NULL AND w.revoked_at IS NULL AND w.valid_until > NEW.issued_at
        AND d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL AND f.revoked_at IS NULL AND f.expires_at > NEW.issued_at
        AND NOT EXISTS (SELECT FROM public.watch_decisions x WHERE x.approval_id = b.approval_id)
      FOR SHARE OF b, w, d, f;
    IF horizon IS NULL OR NEW.revoked_at IS NOT NULL OR NEW.consumed_at IS NOT NULL
       OR NEW.expires_at <= NEW.issued_at OR NEW.expires_at > horizon
       OR NEW.expires_at > NEW.issued_at + interval '120 seconds' THEN
      RAISE EXCEPTION 'unverified watch grant';
    END IF;
    RETURN NEW;
  END IF;
  IF (to_jsonb(NEW) - 'revoked_at' - 'consumed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'revoked_at' - 'consumed_at')
     OR OLD.revoked_at IS NOT NULL OR OLD.consumed_at IS NOT NULL
     OR (NEW.revoked_at IS NULL) = (NEW.consumed_at IS NULL) THEN
    RAISE EXCEPTION 'immutable watch grant';
  END IF;
  IF NEW.consumed_at IS NOT NULL
     AND current_user::pg_catalog.regrole IS DISTINCT FROM (SELECT c.relowner::pg_catalog.regrole FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION 'a watch grant is consumed by its definer only';
  END IF;
  IF NEW.revoked_at IS NOT NULL THEN NEW.revoked_at := clock_timestamp(); END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_watch_decision_grant() FROM PUBLIC;
CREATE TRIGGER guard_watch_decision_grant BEFORE INSERT OR UPDATE ON watch_decision_grants
  FOR EACH ROW EXECUTE FUNCTION guard_watch_decision_grant();

-- Decisions are written by the definer only and never change. A row goes only
-- with its grant (FK cascade, which PostgreSQL runs as the table owner).
CREATE FUNCTION guard_watch_decision() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE'
     OR current_user::pg_catalog.regrole IS DISTINCT FROM (SELECT c.relowner::pg_catalog.regrole FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION 'immutable watch decision';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_watch_decision() FROM PUBLIC;
CREATE TRIGGER guard_watch_decision BEFORE INSERT OR UPDATE OR DELETE ON watch_decisions
  FOR EACH ROW EXECUTE FUNCTION guard_watch_decision();

-- Spend one grant and record the Watch decision in one statement sequence.
-- The signature is verified by the API before this call. Every refusal is NULL.
CREATE FUNCTION public.consume_watch_grant(grant_ref text, tenant text, watch_key text,
  verdict text, sig text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  stamp timestamptz;
  g public.watch_decision_grants%ROWTYPE;
  wkey text;
  receipt text;
BEGIN
  IF session_user <> 'aicos_pairing' OR tenant IS NULL OR public.current_tenant_id() IS DISTINCT FROM tenant
     OR NOT coalesce(verdict IN ('APPROVED','REJECTED'), false)
     OR NOT coalesce(sig ~ '^[A-Za-z0-9_-]{86}$', false) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO g FROM public.watch_decision_grants
    WHERE grant_id = grant_ref AND tenant_id = tenant AND watch_public_key = watch_key
      AND consumed_at IS NULL AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  stamp := clock_timestamp();
  SELECT w.key_id INTO wkey FROM public.watch_credentials w
    JOIN public.device_credentials d ON d.public_key = w.phone_public_key AND d.tenant_id = tenant
      AND d.user_id = w.user_id AND d.phone_session = w.phone_session
    JOIN public.pairing_sessions f ON f.id = w.phone_session AND f.tenant_id = tenant AND f.user_id = w.user_id
      AND f.side = 'phone'
    JOIN public.paired_approvals b ON b.approval_id = g.approval_id AND b.tenant_id = tenant AND b.phone_session_id = f.id
      AND b.recipient_user_id = w.user_id AND b.public_key = w.phone_public_key AND b.action_hash = g.action_hash
    JOIN public.approvals a ON a.id = b.approval_id AND a.tenant_id = tenant AND a.action_hash = b.action_hash
    WHERE w.public_key = watch_key AND w.tenant_id = tenant AND w.revoked_at IS NULL AND w.valid_until > stamp
      AND d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL
      AND f.revoked_at IS NULL AND f.expires_at > stamp
      AND b.revoked_at IS NULL AND b.expires_at > stamp
      AND a.status = 'PENDING' AND a.decided_at IS NULL AND a.consumed_at IS NULL
      AND a.expires_at > stamp AT TIME ZONE 'UTC'
    FOR SHARE OF w, d, f, a FOR UPDATE OF b;
  IF wkey IS NULL OR g.expires_at <= stamp
     OR EXISTS (SELECT FROM public.watch_decisions x WHERE x.approval_id = g.approval_id) THEN
    RETURN NULL;
  END IF;
  UPDATE public.watch_decision_grants SET consumed_at = stamp WHERE grant_id = g.grant_id;
  receipt := 'wr1_' || gen_random_uuid()::text;
  INSERT INTO public.watch_decisions (receipt_id, tenant_id, grant_id, approval_id, action_hash, watch_key_id,
    decision, decided_at, signature)
  VALUES (receipt, tenant, g.grant_id, g.approval_id, g.action_hash, wkey, verdict, stamp, sig);
  RETURN receipt;
END;
$$;
REVOKE ALL ON FUNCTION public.consume_watch_grant(text,text,text,text,text) FROM PUBLIC;
COMMIT;
