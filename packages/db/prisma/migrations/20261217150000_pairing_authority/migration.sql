-- Trusted session and step-up issuers are separate from the application role.
-- No privilege elevation, issuer, login, grants or backfill in this migration.
SET lock_timeout = '3s';
SET statement_timeout = '30s';

BEGIN;
ALTER TABLE device_credentials ADD COLUMN delegation_id TEXT;
CREATE TABLE pairing_sessions (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  side TEXT NOT NULL CHECK (side IN ('owner','phone')),
  authenticated_at TIMESTAMPTZ(3) NOT NULL,
  expires_at TIMESTAMPTZ(3) NOT NULL CHECK (expires_at > authenticated_at),
  revoked_at TIMESTAMPTZ(3)
);
CREATE INDEX pairing_sessions_user_id_tenant_id_idx ON pairing_sessions(user_id,tenant_id);

CREATE TABLE pairing_receipts (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  purpose_hash TEXT NOT NULL UNIQUE CHECK (purpose_hash ~ '^[0-9a-f]{64}$'),
  verified_at TIMESTAMPTZ(3) NOT NULL,
  consumed_at TIMESTAMPTZ(3)
);
CREATE INDEX pairing_receipts_user_id_tenant_id_idx ON pairing_receipts(user_id,tenant_id);

CREATE TABLE pairing_intents (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{64}$'),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  phone_session TEXT NOT NULL CHECK (phone_session <> session_id),
  challenge_hash TEXT NOT NULL UNIQUE CHECK (challenge_hash ~ '^[0-9a-f]{64}$'),
  device_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  public_key TEXT NOT NULL CHECK (public_key ~ '^04[0-9a-f]{128}$'),
  created_at TIMESTAMPTZ(3) NOT NULL,
  proven_at TIMESTAMPTZ(3),
  reviewed_at TIMESTAMPTZ(3),
  decision TEXT CHECK (decision IN ('APPROVE','DENY')),
  receipt_id TEXT UNIQUE,
  authorized_at TIMESTAMPTZ(3),
  valid_until TIMESTAMPTZ(3),
  claimed_at TIMESTAMPTZ(3)
);
CREATE INDEX pairing_intents_user_id_tenant_id_idx ON pairing_intents(user_id,tenant_id);

-- The normal API cannot even read the authority's private records. A separate
-- trusted transaction executor is required. No runtime BYPASSRLS grant.
ALTER TABLE pairing_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE pairing_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE pairing_intents ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON pairing_sessions USING (tenant_id = current_tenant_id() AND false);
CREATE POLICY tenant_rls ON pairing_receipts USING (tenant_id = current_tenant_id() AND false);
CREATE POLICY tenant_rls ON pairing_intents USING (tenant_id = current_tenant_id() AND false);

-- Only the independent issuer can create these records. Identities never
-- change. Revocation and receipt consumption cannot be undone.
CREATE FUNCTION guard_pairing_fact() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF to_jsonb(OLD)->>TG_ARGV[0] IS NOT NULL OR to_jsonb(NEW)->>TG_ARGV[0] IS NULL OR
     (to_jsonb(OLD) - TG_ARGV[0]) IS DISTINCT FROM (to_jsonb(NEW) - TG_ARGV[0]) THEN
    RAISE EXCEPTION 'immutable pairing fact';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER retire_session BEFORE UPDATE ON pairing_sessions
  FOR EACH ROW EXECUTE FUNCTION guard_pairing_fact('revoked_at');
CREATE TRIGGER spend_receipt BEFORE UPDATE ON pairing_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_pairing_fact('consumed_at');

CREATE FUNCTION guard_pairing_intent() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  c public.pairing_challenges%ROWTYPE;
  owner_session public.pairing_sessions%ROWTYPE;
  phone public.pairing_sessions%ROWTYPE;
  receipt public.pairing_receipts%ROWTYPE;
  stamp TIMESTAMPTZ;
BEGIN
  -- Every transition, including final consumption, locks the same two
  -- authenticated principals. A waiter checks database time after all locks.
  -- Match the #617 enrollment lock order, including duplicate begin attempts.
  SELECT * INTO c FROM public.pairing_challenges
    WHERE challenge_hash = NEW.challenge_hash AND tenant_id = NEW.tenant_id
      AND user_id = NEW.user_id AND session_id = NEW.session_id AND version = 1
      AND (consumed_at IS NULL OR NEW.claimed_at IS NOT NULL) FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  SELECT * INTO owner_session FROM public.pairing_sessions
    WHERE id = NEW.session_id AND side = 'owner' AND tenant_id = NEW.tenant_id
      AND user_id = NEW.user_id AND revoked_at IS NULL FOR UPDATE;
  SELECT * INTO phone FROM public.pairing_sessions
    WHERE id = NEW.phone_session AND side = 'phone' AND tenant_id = NEW.tenant_id
      AND user_id = NEW.user_id AND revoked_at IS NULL FOR UPDATE;
  IF owner_session.id IS NULL OR phone.id IS NULL OR
     NOT EXISTS (SELECT 1 FROM public.users WHERE id = NEW.user_id AND tenant_id = NEW.tenant_id) THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'UPDATE' AND OLD.decision IS NULL AND NEW.decision IS NOT NULL THEN
    SELECT * INTO receipt FROM public.pairing_receipts
      WHERE id = NEW.receipt_id AND tenant_id = NEW.tenant_id AND user_id = NEW.user_id
        AND session_id = NEW.session_id AND consumed_at IS NULL FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF;
  END IF;
  stamp := clock_timestamp();
  IF (NEW.claimed_at IS NULL) <> (c.consumed_at IS NULL) OR owner_session.authenticated_at > c.issued_at OR phone.authenticated_at > NEW.created_at OR
     NEW.created_at < c.issued_at OR NEW.created_at > stamp OR stamp >= c.expires_at OR
     stamp >= owner_session.expires_at OR stamp >= phone.expires_at THEN RETURN NULL; END IF;

  IF TG_OP = 'INSERT' THEN
    IF num_nonnulls(NEW.proven_at,NEW.reviewed_at,NEW.decision,NEW.receipt_id,
                    NEW.authorized_at,NEW.valid_until,NEW.claimed_at) <> 0 THEN RETURN NULL; END IF;
  ELSIF OLD.proven_at IS NULL AND NEW.proven_at IS NOT NULL THEN
    IF (to_jsonb(NEW) - 'proven_at') <> (to_jsonb(OLD) - 'proven_at') THEN RETURN NULL; END IF;
    NEW.proven_at := stamp;
  ELSIF OLD.proven_at IS NOT NULL AND OLD.reviewed_at IS NULL AND NEW.reviewed_at IS NOT NULL THEN
    IF (to_jsonb(NEW) - 'reviewed_at') <> (to_jsonb(OLD) - 'reviewed_at') THEN RETURN NULL; END IF;
    NEW.reviewed_at := stamp;
  ELSIF OLD.reviewed_at IS NOT NULL AND OLD.decision IS NULL AND NEW.decision IS NOT NULL THEN
    IF (to_jsonb(NEW) - ARRAY['decision','receipt_id','authorized_at','valid_until']) <>
       (to_jsonb(OLD) - ARRAY['decision','receipt_id','authorized_at','valid_until']) OR
       receipt.verified_at < OLD.reviewed_at OR receipt.verified_at > stamp OR
       stamp >= receipt.verified_at + interval '60 seconds' THEN RETURN NULL; END IF;
    IF NEW.decision = 'APPROVE' THEN
      IF NEW.authorized_at IS NULL OR NEW.valid_until IS NULL OR NEW.authorized_at > stamp OR
         NEW.authorized_at < receipt.verified_at OR NEW.valid_until <= stamp OR
         NEW.valid_until > least(c.expires_at, receipt.verified_at + interval '60 seconds') THEN RETURN NULL; END IF;
    ELSIF NEW.authorized_at IS NOT NULL OR NEW.valid_until IS NOT NULL THEN RETURN NULL;
    END IF;
    UPDATE public.pairing_receipts SET consumed_at = stamp WHERE id = receipt.id AND consumed_at IS NULL;
    IF NOT FOUND THEN RETURN NULL; END IF;
    IF NEW.decision = 'APPROVE' THEN
      INSERT INTO public.device_credentials(delegation_id,public_key,tenant_id,user_id,session_id,phone_session,
        challenge_hash,device_id,key_id,authorized_at,valid_until)
      VALUES (NEW.id,NEW.public_key,NEW.tenant_id,NEW.user_id,NEW.session_id,NEW.phone_session,
        NEW.challenge_hash,NEW.device_id,NEW.key_id,NEW.authorized_at,NEW.valid_until);
    END IF;
  ELSIF OLD.decision = 'APPROVE' AND OLD.claimed_at IS NULL AND NEW.claimed_at IS NOT NULL THEN
    IF (to_jsonb(NEW) - 'claimed_at') <> (to_jsonb(OLD) - 'claimed_at') OR
       stamp >= OLD.valid_until OR stamp < OLD.authorized_at THEN RETURN NULL; END IF;
    NEW.claimed_at := stamp;
  ELSE
    RETURN NULL;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER transition_intent BEFORE INSERT OR UPDATE ON pairing_intents
  FOR EACH ROW EXECUTE FUNCTION guard_pairing_intent();
-- AFTER the #617 credential and challenge update. A missing claim, stale
-- session or ordinary runtime caller rolls back both original writes.
CREATE FUNCTION claim_pairing_intent() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.delegation_id IS NOT NULL AND OLD.enrolled_at IS NULL AND NEW.enrolled_at IS NOT NULL THEN
    UPDATE public.pairing_intents SET claimed_at = NEW.enrolled_at
      WHERE id = OLD.delegation_id AND tenant_id = OLD.tenant_id AND user_id = OLD.user_id
        AND session_id = OLD.session_id AND phone_session = OLD.phone_session
        AND challenge_hash = OLD.challenge_hash AND key_id = OLD.key_id
        AND device_id = OLD.device_id AND public_key = OLD.public_key
        AND decision = 'APPROVE' AND authorized_at = OLD.authorized_at
        AND valid_until = OLD.valid_until AND claimed_at IS NULL;
    IF NOT FOUND THEN RAISE EXCEPTION 'delegation unavailable'; END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER claim_pairing_intent AFTER UPDATE ON device_credentials
  FOR EACH ROW EXECUTE FUNCTION claim_pairing_intent();
COMMIT;
