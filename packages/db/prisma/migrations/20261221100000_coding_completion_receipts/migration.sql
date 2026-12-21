-- Schema batch 2 (KOD-09). Additive only.
-- One terminal coding attestation per (tenant, account, run, attempt), written
-- and delivered only through the two definers below. The runtime role reads the
-- table (tenant policy) but never writes it: guard_coding_completion refuses
-- every write whose current_user is not the table owner (the definers, and the
-- foreign-key cascade, which PostgreSQL runs as the owner). The table keeps the
-- blanket aicos_app grant that app-role-verify expects on every table.
-- EXECUTE on both definers: packages/db/scripts/app-role-setup.sql.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE coding_completion_attestations (
  tenant_id TEXT NOT NULL,
  account TEXT NOT NULL,
  run TEXT NOT NULL CHECK (run ~ '^[A-Za-z0-9_-]{1,128}$'),
  attempt TEXT NOT NULL CHECK (attempt ~ '^[A-Za-z0-9_-]{1,128}$'),
  computer_id UUID NOT NULL,
  key_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('completed','failed','abandoned')),
  work_hash TEXT NOT NULL CHECK (work_hash ~ '^[0-9a-f]{64}$'),
  receipt TEXT NOT NULL CHECK (receipt ~ '^[A-Za-z0-9_-]{32}$'),
  attested_at TIMESTAMPTZ(3) NOT NULL,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  delivered_at TIMESTAMPTZ(3),
  delivered_by UUID,
  CONSTRAINT coding_completion_attestations_pkey PRIMARY KEY (tenant_id, account, run, attempt),
  CONSTRAINT coding_completion_attestations_receipt_key UNIQUE (receipt),
  CONSTRAINT coding_completion_expiry CHECK (expires_at > attested_at AND expires_at <= attested_at + interval '24 hours'),
  CONSTRAINT coding_completion_delivery CHECK (
    (delivered_at IS NULL AND delivered_by IS NULL) OR
    (delivered_at IS NOT NULL AND delivered_by = computer_id AND outcome = 'completed')),
  CONSTRAINT coding_completion_attestations_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT coding_completion_attestations_account_fkey FOREIGN KEY (account)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT coding_completion_attestations_computer_id_fkey FOREIGN KEY (computer_id)
    REFERENCES executor_credentials(computer_id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX coding_completion_attestations_computer_id_idx ON coding_completion_attestations(computer_id);
ALTER TABLE coding_completion_attestations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON coding_completion_attestations USING (tenant_id = current_tenant_id());

-- Invoker trigger: only the table owner writes (definers and FK cascades run as
-- the owner). A new row is undelivered; the one legal update stamps the
-- delivery once and changes nothing else.
CREATE FUNCTION guard_coding_completion() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF current_user::pg_catalog.regrole IS DISTINCT FROM (SELECT c.relowner::pg_catalog.regrole FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION 'coding completion is written by its definers only';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.delivered_at IS NOT NULL OR NEW.delivered_by IS NOT NULL THEN
      RAISE EXCEPTION 'a new coding completion is undelivered';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.delivered_at IS NOT NULL OR NEW.delivered_at IS NULL
     OR (to_jsonb(NEW) - 'delivered_at' - 'delivered_by') IS DISTINCT FROM
        (to_jsonb(OLD) - 'delivered_at' - 'delivered_by') THEN
    RAISE EXCEPTION 'immutable coding completion';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_coding_completion() FROM PUBLIC;
CREATE TRIGGER guard_coding_completion BEFORE INSERT OR UPDATE OR DELETE ON coding_completion_attestations
  FOR EACH ROW EXECUTE FUNCTION guard_coding_completion();

-- Attest once. Both dates come from one database clock reading; a repeat for the
-- same attempt returns the stored row with created = false and writes no audit.
-- Never raises for a refusal: no row back.
CREATE FUNCTION public.attest_coding_completion(tenant text, actor text, run_ref text, attempt_ref text,
  computer uuid, key_ref text, verdict text, digest text, receipt_ref text, ttl_ms integer)
RETURNS TABLE(tenant_id text, account text, run text, attempt text, computer_id uuid, key_id text,
  outcome text, work_hash text, receipt text, attested_at timestamptz, expires_at timestamptz,
  delivered_at timestamptz, delivered_by uuid, created boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
#variable_conflict use_column
DECLARE
  v_now timestamptz;
  made boolean := false;
BEGIN
  IF tenant IS NULL OR actor IS NULL OR computer IS NULL OR key_ref IS NULL
     OR public.current_tenant_id() IS DISTINCT FROM tenant
     OR NOT coalesce(run_ref ~ '^[A-Za-z0-9_-]{1,128}$', false)
     OR NOT coalesce(attempt_ref ~ '^[A-Za-z0-9_-]{1,128}$', false)
     OR NOT coalesce(verdict IN ('completed','failed','abandoned'), false)
     OR NOT coalesce(digest ~ '^[0-9a-f]{64}$', false)
     OR NOT coalesce(receipt_ref ~ '^[A-Za-z0-9_-]{32}$', false)
     OR NOT coalesce(ttl_ms BETWEEN 1 AND 86400000, false) THEN
    RETURN;
  END IF;
  PERFORM 1 FROM public.users u WHERE u.id = actor AND u.tenant_id = tenant FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM public.executor_credentials k
    WHERE k.computer_id = computer AND k.key_id = key_ref AND k.tenant_id = tenant
      AND k.user_id = actor AND k.revoked_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  v_now := date_trunc('milliseconds', clock_timestamp());
  INSERT INTO public.coding_completion_attestations AS a
    (tenant_id, account, run, attempt, computer_id, key_id, outcome, work_hash, receipt, attested_at, expires_at)
  VALUES (tenant, actor, run_ref, attempt_ref, computer, key_ref, verdict, digest, receipt_ref,
    v_now, v_now + ttl_ms * interval '1 millisecond')
  ON CONFLICT ON CONSTRAINT coding_completion_attestations_pkey DO NOTHING;
  made := FOUND;
  IF made THEN
    INSERT INTO public.activity_log (id, tenant_id, actor, action, resource, resource_id, details)
    VALUES (gen_random_uuid()::text, tenant, actor, 'coding.completion.attested', 'coding_completion',
      run_ref || ':' || attempt_ref,
      jsonb_build_object('run', run_ref, 'attempt', attempt_ref, 'computerId', computer, 'outcome', verdict));
  END IF;
  RETURN QUERY SELECT a.tenant_id, a.account, a.run, a.attempt, a.computer_id, a.key_id, a.outcome,
      a.work_hash, a.receipt, a.attested_at, a.expires_at, a.delivered_at, a.delivered_by, made
    FROM public.coding_completion_attestations a
    WHERE a.tenant_id = tenant AND a.account = actor AND a.run = run_ref AND a.attempt = attempt_ref;
END;
$$;
REVOKE ALL ON FUNCTION public.attest_coding_completion(text,text,text,text,uuid,text,text,text,text,integer) FROM PUBLIC;

-- Deliver once. Lock order as revokeExecutor: the computer key, then the
-- attestation. Every refusal is no row (replay, other computer or key, revoked
-- key, wrong receipt, expired, not completed, other tenant or account).
CREATE FUNCTION public.consume_coding_completion(tenant text, actor text, run_ref text, attempt_ref text,
  receipt_ref text, computer uuid, key_ref text)
RETURNS TABLE(tenant_id text, account text, run text, attempt text, computer_id uuid, key_id text,
  outcome text, work_hash text, receipt text, attested_at timestamptz, expires_at timestamptz,
  delivered_at timestamptz, delivered_by uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
#variable_conflict use_column
DECLARE
  stamp timestamptz;
BEGIN
  IF tenant IS NULL OR actor IS NULL OR computer IS NULL OR key_ref IS NULL
     OR public.current_tenant_id() IS DISTINCT FROM tenant
     OR NOT coalesce(run_ref ~ '^[A-Za-z0-9_-]{1,128}$', false)
     OR NOT coalesce(attempt_ref ~ '^[A-Za-z0-9_-]{1,128}$', false)
     OR NOT coalesce(receipt_ref ~ '^[A-Za-z0-9_-]{32}$', false) THEN
    RETURN;
  END IF;
  PERFORM 1 FROM public.executor_credentials k
    WHERE k.computer_id = computer AND k.key_id = key_ref AND k.tenant_id = tenant
      AND k.user_id = actor AND k.revoked_at IS NULL FOR SHARE;
  IF NOT FOUND THEN RETURN; END IF;
  PERFORM 1 FROM public.coding_completion_attestations a
    WHERE a.tenant_id = tenant AND a.account = actor AND a.run = run_ref AND a.attempt = attempt_ref FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;
  stamp := clock_timestamp();
  RETURN QUERY UPDATE public.coding_completion_attestations a SET delivered_at = stamp, delivered_by = computer
    WHERE a.tenant_id = tenant AND a.account = actor AND a.run = run_ref AND a.attempt = attempt_ref
      AND a.outcome = 'completed' AND a.receipt = receipt_ref AND a.computer_id = computer
      AND a.key_id = key_ref AND a.delivered_at IS NULL AND a.expires_at > stamp
    RETURNING a.tenant_id, a.account, a.run, a.attempt, a.computer_id, a.key_id, a.outcome,
      a.work_hash, a.receipt, a.attested_at, a.expires_at, a.delivered_at, a.delivered_by;
  IF FOUND THEN
    INSERT INTO public.activity_log (id, tenant_id, actor, action, resource, resource_id, details)
    VALUES (gen_random_uuid()::text, tenant, actor, 'coding.completion.delivered', 'coding_completion',
      run_ref || ':' || attempt_ref,
      jsonb_build_object('run', run_ref, 'attempt', attempt_ref, 'computerId', computer));
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.consume_coding_completion(text,text,text,text,text,uuid,text) FROM PUBLIC;
COMMIT;
