-- Schema batch 5 (KOD-10, and a low point of the batch 4 b review). Additive: a fourth
-- session kind 'code' (a metered CLI session outside a run) that names its person, so that
-- open holds can be limited and closed per person. NULL for the three older kinds. No foreign
-- key: the record outlives the account. The guard is its present body plus the person check.
-- The session kind check is replaced by a wider one; no stored row can break it.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE spend_session_holds
  ADD COLUMN user_id TEXT,
  -- squawk-ignore ban-drop-constraint
  DROP CONSTRAINT spend_session_holds_session_kind_check,
  ADD CONSTRAINT spend_session_holds_session_kind_check
    CHECK (session_kind IN ('research','compare','cascade','code')) NOT VALID,
  ADD CONSTRAINT spend_session_holds_code_user_check
    CHECK (session_kind <> 'code' OR user_id IS NOT NULL) NOT VALID;

CREATE OR REPLACE FUNCTION guard_spend_session_hold() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' THEN RAISE EXCEPTION 'invalid initial hold'; END IF;
    PERFORM 1 FROM public.tenants WHERE id = NEW.tenant_id FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown spend tenant'; END IF;
    IF NEW.company_id IS NOT NULL THEN
      PERFORM 1 FROM public.companies
        WHERE id = NEW.company_id AND tenant_id = NEW.tenant_id AND status = 'ACTIVE' FOR SHARE;
      IF NOT FOUND THEN RAISE EXCEPTION 'inactive spend company'; END IF;
    END IF;
    IF NEW.user_id IS NOT NULL THEN
      PERFORM 1 FROM public.users WHERE id = NEW.user_id AND tenant_id = NEW.tenant_id;
      IF NOT FOUND THEN RAISE EXCEPTION 'unknown spend user'; END IF;
    END IF;
    NEW.created_at := clock_timestamp();
  ELSE
    IF OLD.state <> 'open' OR NEW.state = 'open' OR
       (to_jsonb(NEW) - ARRAY['state','actual','closed_at']) <>
       (to_jsonb(OLD) - ARRAY['state','actual','closed_at']) THEN
      RAISE EXCEPTION 'invalid spend transition';
    END IF;
    NEW.closed_at := clock_timestamp();
  END IF;
  RETURN NEW;
END;
$$;

-- Unchanged body of 20261217165000; now with a fixed path and closed to PUBLIC, like every
-- later guard. It stays an invoker: the tenants row is readable by every role that can delete.
CREATE OR REPLACE FUNCTION retain_spend_state() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.tenants WHERE id = OLD.tenant_id) THEN
    RAISE EXCEPTION 'retained spend state';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION retain_spend_state() FROM PUBLIC;
COMMIT;
