-- Additive G05 storage only. No trust is bootstrapped by this migration.
SET lock_timeout = '3s';
SET statement_timeout = '30s';

BEGIN;
CREATE TABLE pairing_challenges (
  challenge_hash TEXT PRIMARY KEY CHECK (challenge_hash ~ '^[0-9a-f]{64}$'),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  version BIGINT NOT NULL CHECK (version = 1),
  issued_at TIMESTAMPTZ(3) NOT NULL,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  consumed_at TIMESTAMPTZ(3),
  CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '120 seconds')
);
CREATE INDEX pairing_challenges_user_id_tenant_id_idx ON pairing_challenges(user_id, tenant_id);
CREATE INDEX pairing_challenges_expires_at_idx ON pairing_challenges(expires_at);

CREATE TABLE device_credentials (
  public_key TEXT PRIMARY KEY CHECK (public_key ~ '^04[0-9a-f]{128}$'),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id TEXT NOT NULL,
  phone_session TEXT NOT NULL CHECK (phone_session <> session_id AND phone_session <> ''),
  challenge_hash TEXT NOT NULL UNIQUE CHECK (challenge_hash ~ '^[0-9a-f]{64}$'),
  device_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  authorized_at TIMESTAMPTZ(3) NOT NULL,
  valid_until TIMESTAMPTZ(3) NOT NULL,
  enrolled_at TIMESTAMPTZ(3),
  revoked_at TIMESTAMPTZ(3),
  CHECK (valid_until > authorized_at AND valid_until <= authorized_at + interval '120 seconds'),
  UNIQUE (user_id, tenant_id, key_id)
);

ALTER TABLE pairing_challenges ENABLE ROW LEVEL SECURITY;
CREATE POLICY challenge_read ON pairing_challenges FOR SELECT USING (tenant_id = current_tenant_id());
CREATE POLICY challenge_issue ON pairing_challenges FOR INSERT
  WITH CHECK (tenant_id = current_tenant_id() AND consumed_at IS NULL);
CREATE POLICY challenge_use ON pairing_challenges FOR UPDATE
  USING (tenant_id = current_tenant_id() AND consumed_at IS NULL)
  WITH CHECK (tenant_id = current_tenant_id() AND consumed_at IS NOT NULL);

ALTER TABLE device_credentials ENABLE ROW LEVEL SECURITY;
CREATE POLICY credential_read ON device_credentials FOR SELECT USING (tenant_id = current_tenant_id());
CREATE POLICY credential_change ON device_credentials FOR UPDATE
  USING (tenant_id = current_tenant_id() AND revoked_at IS NULL)
  WITH CHECK (tenant_id = current_tenant_id());

-- These triggers are invoker-rights. Only monotone state transitions are legal.
CREATE FUNCTION guard_pairing_challenge() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL OR
     (to_jsonb(NEW) - 'consumed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'consumed_at') THEN
    RAISE EXCEPTION 'immutable pairing challenge';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_pairing_challenge BEFORE UPDATE ON pairing_challenges
  FOR EACH ROW EXECUTE FUNCTION guard_pairing_challenge();

-- The credential UPDATE already owns the key row. Take the challenge lock
-- before reading the clock, so a waiter cannot use an expired delegation.
CREATE FUNCTION guard_device_credential() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  challenge public.pairing_challenges%ROWTYPE;
  at_time TIMESTAMPTZ;
BEGIN
  IF OLD.revoked_at IS NOT NULL OR
     (to_jsonb(NEW) - 'revoked_at' - 'enrolled_at') IS DISTINCT FROM
     (to_jsonb(OLD) - 'revoked_at' - 'enrolled_at') THEN
    RAISE EXCEPTION 'immutable device identity';
  END IF;
  IF NEW.revoked_at IS NOT NULL AND NEW.enrolled_at IS NOT DISTINCT FROM OLD.enrolled_at THEN
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF NEW.revoked_at IS NOT NULL OR OLD.enrolled_at IS NOT NULL OR NEW.enrolled_at IS NULL THEN
    RAISE EXCEPTION 'invalid device transition';
  END IF;
  SELECT * INTO challenge FROM public.pairing_challenges
    WHERE challenge_hash = OLD.challenge_hash AND version = 1 AND tenant_id = OLD.tenant_id
      AND user_id = OLD.user_id AND session_id = OLD.session_id AND consumed_at IS NULL
    FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  at_time := clock_timestamp();
  IF challenge.issued_at > OLD.authorized_at OR OLD.authorized_at > at_time OR
     at_time >= OLD.valid_until OR at_time >= challenge.expires_at THEN
    RETURN NULL;
  END IF;
  UPDATE public.pairing_challenges SET consumed_at = at_time WHERE challenge_hash = OLD.challenge_hash AND consumed_at IS NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  NEW.enrolled_at := at_time;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_device_credential BEFORE UPDATE ON device_credentials
  FOR EACH ROW EXECUTE FUNCTION guard_device_credential();
COMMIT;
