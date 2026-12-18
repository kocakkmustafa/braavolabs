SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE work_sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  company_id text NOT NULL REFERENCES companies(id) ON DELETE CASCADE,
  owner_id text REFERENCES users(id) ON DELETE SET NULL,
  closed boolean NOT NULL DEFAULT false,
  revision bigint NOT NULL DEFAULT 1 CHECK (revision BETWEEN 1 AND 9007199254740991)
);
-- Keep the original membership even if a run disappears. A missing run
-- invalidates the snapshot rather than silently lowering the total.
CREATE TABLE work_session_runs (
  run_id text PRIMARY KEY,
  tenant_id text NOT NULL,
  session_id uuid NOT NULL REFERENCES work_sessions(id) ON DELETE CASCADE
);
CREATE INDEX work_session_runs_session_id_idx ON work_session_runs(session_id);
-- System workers also update runs and steps without a tenant GUC.
ALTER TABLE work_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE work_session_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON work_sessions USING (tenant_id = current_tenant_id() OR current_tenant_id() IS NULL);
CREATE POLICY tenant_rls ON work_session_runs USING (tenant_id = current_tenant_id() OR current_tenant_id() IS NULL);

CREATE FUNCTION guard_work_session() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 AND NOT EXISTS (SELECT FROM companies WHERE id = OLD.company_id) THEN RETURN OLD; END IF;
  ELSIF pg_trigger_depth() > 1 AND NEW.owner_id IS NULL AND OLD.owner_id IS NOT NULL
    AND NOT EXISTS (SELECT FROM users WHERE id = OLD.owner_id) THEN
    NEW.closed := true;
    NEW.revision := OLD.revision + 1;
    RETURN NEW;
  ELSIF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.owner_id) IS NOT DISTINCT FROM
        (OLD.id, OLD.tenant_id, OLD.company_id, OLD.owner_id)
    AND NEW.revision = OLD.revision + 1 AND (NOT OLD.closed OR NEW.closed) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid work session mutation';
END;
$$;
CREATE TRIGGER guard_work_session BEFORE UPDATE OR DELETE ON work_sessions
  FOR EACH ROW EXECUTE FUNCTION guard_work_session();

CREATE FUNCTION guard_work_session_run() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND pg_trigger_depth() = 2 THEN RETURN NEW; END IF;
  IF TG_OP = 'DELETE' AND pg_trigger_depth() > 1 AND
    NOT EXISTS (SELECT FROM work_sessions WHERE id = OLD.session_id) THEN RETURN OLD; END IF;
  RAISE EXCEPTION 'Immutable work session membership';
END;
$$;
CREATE TRIGGER guard_work_session_run BEFORE INSERT OR UPDATE OR DELETE ON work_session_runs
  FOR EACH ROW EXECUTE FUNCTION guard_work_session_run();

CREATE FUNCTION link_work_session() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  requested uuid := nullif(current_setting('app.work_session', true), '')::uuid;
BEGIN
  IF requested IS NULL THEN RETURN NEW; END IF;
  SET LOCAL app.work_session = '';
  UPDATE work_sessions s SET revision = revision + 1
    WHERE s.id = requested AND NOT s.closed AND s.tenant_id = NEW.tenant_id
      AND s.company_id = NEW.workspace_id AND s.owner_id = NEW.owner_user_id
      AND NEW.trigger = 'manual' AND NEW.status = 'PENDING'
      AND EXISTS (SELECT FROM pipelines p JOIN companies c ON c.id = p.company_id
        JOIN company_members m ON m.company_id = c.id AND m.tenant_id = c.tenant_id
        JOIN users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
        WHERE p.id = NEW.pipeline_id AND c.id = s.company_id AND c.tenant_id = s.tenant_id
          AND c.status = 'ACTIVE' AND m.user_id = s.owner_id AND m.role IN ('MEMBER','OWNER')
        FOR SHARE OF p,c,m,u);
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid work session'; END IF;
  INSERT INTO work_session_runs VALUES (NEW.id, NEW.tenant_id, requested);
  RETURN NEW;
END;
$$;
CREATE TRIGGER link_work_session AFTER INSERT ON runs FOR EACH ROW EXECUTE FUNCTION link_work_session();

-- Serialize revision changes with the underlying write, including late
-- settlements after close, system workers and both sides of a moved step.
CREATE FUNCTION advance_work_revision() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  prior text;
  current_run text;
BEGIN
  IF TG_TABLE_NAME = 'runs' THEN
    prior := OLD.id;
  ELSE
    IF TG_OP <> 'INSERT' THEN prior := OLD.run_id; END IF;
    IF TG_OP <> 'DELETE' THEN current_run := NEW.run_id; END IF;
  END IF;
  UPDATE work_sessions s SET revision = revision + 1 FROM work_session_runs r
    WHERE r.run_id IN (prior,current_run) AND r.session_id = s.id AND r.tenant_id = s.tenant_id;
  RETURN NULL;
END;
$$;
CREATE TRIGGER advance_work_run AFTER UPDATE OR DELETE ON runs FOR EACH ROW EXECUTE FUNCTION advance_work_revision();
CREATE TRIGGER advance_work_step AFTER INSERT OR UPDATE OR DELETE ON run_steps FOR EACH ROW EXECUTE FUNCTION advance_work_revision();
CREATE TRIGGER advance_work_hold AFTER INSERT OR UPDATE OR DELETE ON spend_holds FOR EACH ROW EXECUTE FUNCTION advance_work_revision();
COMMIT;
