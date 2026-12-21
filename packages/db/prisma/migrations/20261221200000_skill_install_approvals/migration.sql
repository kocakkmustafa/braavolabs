-- Schema batch 3 (ENT-03). Additive only.
-- Single-use skill install approvals, bound to tenant, user and decision digest,
-- issued and spent only through the two definers below with database-clock
-- expiry (at most 10 minutes). The runtime role reads the table (tenant policy)
-- but never writes it: guard_skill_install_approval refuses every write whose
-- current_user is not the table owner (the definers, and the foreign-key
-- cascade, which PostgreSQL runs as the owner). The table keeps the blanket
-- aicos_app grant that app-role-verify expects on every table.
-- EXECUTE on both definers: packages/db/scripts/app-role-setup.sql.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE skill_install_approvals (
  id TEXT NOT NULL CHECK (id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  decision_digest TEXT NOT NULL CHECK (decision_digest ~ '^[0-9a-f]{64}$'),
  operation TEXT NOT NULL CHECK (operation IN ('install','update','recover')),
  skill_name TEXT NOT NULL CHECK (skill_name ~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$'),
  skill_version TEXT NOT NULL CHECK (char_length(skill_version) BETWEEN 5 AND 80),
  sha256 TEXT NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
  issued_at TIMESTAMPTZ(3) NOT NULL,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  consumed_at TIMESTAMPTZ(3),
  CONSTRAINT skill_install_approvals_pkey PRIMARY KEY (id),
  CONSTRAINT skill_install_approvals_expiry CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '10 minutes'),
  CONSTRAINT skill_install_approvals_spend CHECK (consumed_at IS NULL OR (consumed_at >= issued_at AND consumed_at < expires_at)),
  CONSTRAINT skill_install_approvals_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT skill_install_approvals_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX skill_install_approvals_tenant_id_user_id_issued_at_idx ON skill_install_approvals(tenant_id, user_id, issued_at);
CREATE INDEX skill_install_approvals_user_id_idx ON skill_install_approvals(user_id);
ALTER TABLE skill_install_approvals ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON skill_install_approvals USING (tenant_id = current_tenant_id());

-- Invoker trigger: only the table owner writes (definers and FK cascades run as
-- the owner). A new row is unspent; the one legal update stamps the spend once
-- and changes nothing else.
CREATE FUNCTION guard_skill_install_approval() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF current_user::pg_catalog.regrole IS DISTINCT FROM (SELECT c.relowner::pg_catalog.regrole FROM pg_catalog.pg_class c WHERE c.oid = TG_RELID) THEN
    RAISE EXCEPTION 'skill install approvals are written by their definers only';
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.consumed_at IS NOT NULL THEN
      RAISE EXCEPTION 'a new skill install approval is unspent';
    END IF;
    RETURN NEW;
  END IF;
  IF OLD.consumed_at IS NOT NULL OR NEW.consumed_at IS NULL
     OR (to_jsonb(NEW) - 'consumed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'consumed_at') THEN
    RAISE EXCEPTION 'immutable skill install approval';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_skill_install_approval() FROM PUBLIC;
CREATE TRIGGER guard_skill_install_approval BEFORE INSERT OR UPDATE OR DELETE ON skill_install_approvals
  FOR EACH ROW EXECUTE FUNCTION guard_skill_install_approval();

-- Issue once. Both dates come from one database clock reading. Returns the
-- expiry, or NULL for any refusal (bad shape, other tenant, actor not an OWNER or
-- ADMIN of the tenant, repeated id). Never raises for a refusal.
CREATE FUNCTION public.issue_skill_install_approval(tenant text, actor text, approval_id text, digest text,
  op text, name text, ver text, hash text, ttl_ms integer)
RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_now timestamptz;
  v_expires timestamptz;
BEGIN
  IF tenant IS NULL OR actor IS NULL
     OR public.current_tenant_id() IS DISTINCT FROM tenant
     OR NOT coalesce(approval_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
     OR NOT coalesce(digest ~ '^[0-9a-f]{64}$', false)
     OR NOT coalesce(op IN ('install','update','recover'), false)
     OR NOT coalesce(name ~ '^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$', false)
     OR NOT coalesce(char_length(ver) BETWEEN 5 AND 80, false)
     OR NOT coalesce(hash ~ '^[0-9a-f]{64}$', false)
     OR NOT coalesce(ttl_ms BETWEEN 1 AND 600000, false) THEN
    RETURN NULL;
  END IF;
  PERFORM 1 FROM public.users u
    WHERE u.id = actor AND u.tenant_id = tenant AND u.role IN ('OWNER','ADMIN') FOR SHARE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  v_now := date_trunc('milliseconds', clock_timestamp());
  INSERT INTO public.skill_install_approvals AS a
    (id, tenant_id, user_id, decision_digest, operation, skill_name, skill_version, sha256, issued_at, expires_at)
  VALUES (approval_id, tenant, actor, digest, op, name, ver, hash, v_now, v_now + ttl_ms * interval '1 millisecond')
  ON CONFLICT ON CONSTRAINT skill_install_approvals_pkey DO NOTHING
  RETURNING a.expires_at INTO v_expires;
  IF v_expires IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.activity_log (id, tenant_id, actor, action, resource, resource_id, details)
  VALUES (gen_random_uuid()::text, tenant, actor, 'skill.install.approved', 'skill', name || '@' || ver,
    jsonb_build_object('approvalId', approval_id, 'operation', op, 'sha256', hash));
  RETURN v_expires;
END;
$$;
REVOKE ALL ON FUNCTION public.issue_skill_install_approval(text,text,text,text,text,text,text,text,integer) FROM PUBLIC;

-- Spend once. One clock reading serves both SET and WHERE, so the spend CHECK
-- cannot raise at the expiry edge. Every refusal is false (replay, wrong digest,
-- other user or tenant, expired, unknown id); concurrent spends serialize on the
-- row and exactly one sees consumed_at IS NULL.
CREATE FUNCTION public.consume_skill_install_approval(tenant text, actor text, approval_id text, digest text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  v_now timestamptz;
  v_name text;
  v_ver text;
  v_op text;
BEGIN
  IF tenant IS NULL OR actor IS NULL
     OR public.current_tenant_id() IS DISTINCT FROM tenant
     OR NOT coalesce(approval_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$', false)
     OR NOT coalesce(digest ~ '^[0-9a-f]{64}$', false) THEN
    RETURN false;
  END IF;
  v_now := date_trunc('milliseconds', clock_timestamp());
  UPDATE public.skill_install_approvals a SET consumed_at = v_now
    WHERE a.id = approval_id AND a.tenant_id = tenant AND a.user_id = actor
      AND a.decision_digest = digest AND a.consumed_at IS NULL AND a.issued_at <= v_now AND a.expires_at > v_now
    RETURNING a.skill_name, a.skill_version, a.operation INTO v_name, v_ver, v_op;
  IF NOT FOUND THEN RETURN false; END IF;
  INSERT INTO public.activity_log (id, tenant_id, actor, action, resource, resource_id, details)
  VALUES (gen_random_uuid()::text, tenant, actor, 'skill.install.consumed', 'skill', v_name || '@' || v_ver,
    jsonb_build_object('approvalId', approval_id, 'operation', v_op));
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.consume_skill_install_approval(text,text,text,text) FROM PUBLIC;
COMMIT;
