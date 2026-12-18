SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE schedule_policies (
  pipeline_id text PRIMARY KEY REFERENCES pipelines(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  revision uuid NOT NULL DEFAULT gen_random_uuid(),
  active_since timestamptz(3) NOT NULL DEFAULT clock_timestamp(),
  threshold bigint CHECK (threshold BETWEEN 1 AND 9007199254740991),
  paused_revision uuid CHECK (paused_revision IS NULL OR (threshold IS NOT NULL AND paused_revision = revision))
);
CREATE TABLE schedule_attempts (
  run_id text PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  revision uuid NOT NULL
);
-- Follow pipelines and runs for the system-scoped schedule workers.
ALTER TABLE schedule_policies ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON schedule_policies USING (current_tenant_id() IS NULL OR tenant_id = current_tenant_id());
ALTER TABLE schedule_attempts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON schedule_attempts USING (current_tenant_id() IS NULL OR tenant_id = current_tenant_id());

CREATE FUNCTION reset_schedule_threshold() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.revision := gen_random_uuid();
  NEW.active_since := clock_timestamp();
  NEW.paused_revision := NULL;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reset_schedule_threshold BEFORE UPDATE OF threshold ON schedule_policies
  FOR EACH ROW EXECUTE FUNCTION reset_schedule_threshold();

-- Includes same-value manual pause and resume. Last-fire stamps are not edits.
CREATE FUNCTION reset_schedule_policy() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.company_id <> NEW.company_id OR NEW.trigger <> 'SCHEDULED' OR NEW.schedule IS NULL THEN
    UPDATE schedule_policies SET threshold = NULL, paused_revision = NULL,
      revision = gen_random_uuid(), active_since = clock_timestamp(),
      company_id = NEW.company_id, tenant_id = (SELECT tenant_id FROM companies WHERE id = NEW.company_id)
      WHERE pipeline_id = NEW.id;
  ELSE
    UPDATE schedule_policies SET revision = gen_random_uuid(), active_since = clock_timestamp(),
      paused_revision = NULL WHERE pipeline_id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER reset_schedule_policy AFTER UPDATE OF company_id, name, description, trigger,
  pipeline_type, manager_agent_id, max_delegation_depth, schedule, steps, config, enabled
  ON pipelines FOR EACH ROW EXECUTE FUNCTION reset_schedule_policy();

-- Never backfill old runs or attribute late completions to a new revision.
CREATE FUNCTION tag_schedule_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO schedule_attempts(run_id, tenant_id, revision)
    SELECT NEW.id, s.tenant_id, s.revision FROM schedule_policies s
    JOIN pipelines p ON p.id = s.pipeline_id AND p.company_id = s.company_id
    JOIN companies c ON c.id = s.company_id AND c.tenant_id = s.tenant_id
    WHERE s.pipeline_id = NEW.pipeline_id AND s.threshold IS NOT NULL
      AND s.tenant_id = NEW.tenant_id AND s.company_id = NEW.workspace_id
      AND p.enabled AND p.trigger = 'SCHEDULED' AND p.schedule IS NOT NULL AND c.status = 'ACTIVE';
  RETURN NEW;
END;
$$;
CREATE TRIGGER tag_schedule_attempt AFTER INSERT ON runs FOR EACH ROW
  WHEN (NEW.trigger = 'scheduled') EXECUTE FUNCTION tag_schedule_attempt();
COMMIT;
