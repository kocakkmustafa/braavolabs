-- Schema batch 5 (EKP-03 c, KOD-02). Additive: five nullable columns on runs in one short lock.
-- owner_consent_*: the person who last accepted paying for this run with their own key, and the
-- plan they saw. member_payer_*: whose key pays, fixed by the first send. target_computer_id:
-- the only computer that may take the run. NULL everywhere = today's behaviour; no backfill.
-- No foreign keys, as for owner_user_id: the id of a removed person or computer matches nobody,
-- so nothing is spent and nothing can take the run.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE runs
  ADD COLUMN owner_consent_user_id TEXT,
  ADD COLUMN owner_consent_plan_hash TEXT,
  ADD COLUMN member_payer_user_id TEXT,
  ADD COLUMN member_payer_provider "AIProvider",
  ADD COLUMN target_computer_id UUID;
ALTER TABLE runs
  ADD CONSTRAINT runs_owner_consent_check CHECK (
    (owner_consent_user_id IS NULL) = (owner_consent_plan_hash IS NULL)
    AND (owner_consent_plan_hash IS NULL OR owner_consent_plan_hash ~ '^[0-9a-f]{64}$')) NOT VALID,
  ADD CONSTRAINT runs_member_payer_check CHECK (
    (member_payer_user_id IS NULL) = (member_payer_provider IS NULL)) NOT VALID;

-- Set once, and only to the owner who consented, a person of the run's tenant. A run never
-- starts with a payer. Owner and consent may still change afterwards, so the spend gate must
-- compare payer, owner and consent again before every send.
CREATE FUNCTION guard_run_member_payer() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN RAISE EXCEPTION 'invalid run payer'; END IF;
  IF OLD.member_payer_user_id IS NOT NULL THEN RAISE EXCEPTION 'immutable run payer'; END IF;
  IF NEW.owner_user_id IS DISTINCT FROM NEW.member_payer_user_id
     OR NEW.owner_consent_user_id IS DISTINCT FROM NEW.member_payer_user_id THEN
    RAISE EXCEPTION 'invalid run payer';
  END IF;
  PERFORM 1 FROM public.users u WHERE u.id = NEW.member_payer_user_id AND u.tenant_id = NEW.tenant_id;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid run payer'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_run_member_payer() FROM PUBLIC;
CREATE TRIGGER guard_run_member_payer_insert BEFORE INSERT ON runs
  FOR EACH ROW WHEN (NEW.member_payer_user_id IS NOT NULL OR NEW.member_payer_provider IS NOT NULL)
  EXECUTE FUNCTION guard_run_member_payer();
CREATE TRIGGER guard_run_member_payer_update BEFORE UPDATE OF member_payer_user_id, member_payer_provider ON runs
  FOR EACH ROW WHEN (NEW.member_payer_user_id IS DISTINCT FROM OLD.member_payer_user_id
    OR NEW.member_payer_provider IS DISTINCT FROM OLD.member_payer_provider)
  EXECUTE FUNCTION guard_run_member_payer();

CREATE FUNCTION guard_run_target() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN RAISE EXCEPTION 'immutable run target'; END IF;
  -- Invoker: RLS hides another tenant's computer.
  PERFORM 1 FROM public.executor_credentials e
    WHERE e.computer_id = NEW.target_computer_id AND e.tenant_id = NEW.tenant_id
      AND e.user_id = NEW.owner_user_id AND e.revoked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'invalid run target'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_run_target() FROM PUBLIC;
CREATE TRIGGER guard_run_target_insert BEFORE INSERT ON runs
  FOR EACH ROW WHEN (NEW.target_computer_id IS NOT NULL) EXECUTE FUNCTION guard_run_target();
CREATE TRIGGER guard_run_target_update BEFORE UPDATE OF target_computer_id ON runs
  FOR EACH ROW WHEN (NEW.target_computer_id IS DISTINCT FROM OLD.target_computer_id)
  EXECUTE FUNCTION guard_run_target();
COMMIT;
