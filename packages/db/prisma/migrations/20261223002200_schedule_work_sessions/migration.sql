-- Schema batch 5 (OTO-06). Additive: a work session may belong to one schedule, so that a
-- scheduled run can be bound to it and taken by its owner's computer. NULL = an interactive
-- session, as today. A scheduled run never joins an interactive session and a manual run never
-- joins a schedule's. Nothing opens such a session yet, so no run behaves differently.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE work_sessions ADD COLUMN schedule_pipeline_id TEXT NULL;
ALTER TABLE work_sessions ADD CONSTRAINT work_sessions_schedule_pipeline_id_fkey
  FOREIGN KEY (schedule_pipeline_id) REFERENCES pipelines(id) ON DELETE CASCADE ON UPDATE NO ACTION NOT VALID;

CREATE FUNCTION guard_schedule_session() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.pipelines p
    JOIN public.companies c ON c.id = p.company_id
    JOIN public.company_members m ON m.company_id = c.id AND m.tenant_id = c.tenant_id
    JOIN public.users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
    WHERE p.id = NEW.schedule_pipeline_id AND p.trigger = 'SCHEDULED'
      AND c.id = NEW.company_id AND c.tenant_id = NEW.tenant_id AND c.status = 'ACTIVE'
      AND m.user_id = NEW.owner_id AND m.role IN ('MEMBER','OWNER')
    FOR SHARE OF p, c, m, u;
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid schedule session'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_schedule_session() FROM PUBLIC;
CREATE TRIGGER guard_schedule_session BEFORE INSERT ON work_sessions
  FOR EACH ROW WHEN (NEW.schedule_pipeline_id IS NOT NULL) EXECUTE FUNCTION guard_schedule_session();

-- Present body, now with a fixed search path, plus: the schedule is part of the identity, and the row may go with its pipeline.
CREATE OR REPLACE FUNCTION guard_work_session() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() > 1 AND (NOT EXISTS (SELECT FROM public.companies WHERE id = OLD.company_id)
      OR (OLD.schedule_pipeline_id IS NOT NULL
        AND NOT EXISTS (SELECT FROM public.pipelines WHERE id = OLD.schedule_pipeline_id))) THEN RETURN OLD; END IF;
  ELSIF pg_trigger_depth() > 1 AND NEW.owner_id IS NULL AND OLD.owner_id IS NOT NULL
    AND NOT EXISTS (SELECT FROM public.users WHERE id = OLD.owner_id) THEN
    NEW.closed := true;
    NEW.revision := OLD.revision + 1;
    RETURN NEW;
  ELSIF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.owner_id, NEW.schedule_pipeline_id) IS NOT DISTINCT FROM
        (OLD.id, OLD.tenant_id, OLD.company_id, OLD.owner_id, OLD.schedule_pipeline_id)
    AND NEW.revision = OLD.revision + 1 AND (NOT OLD.closed OR NEW.closed) THEN
    RETURN NEW;
  END IF;
  RAISE EXCEPTION 'Invalid work session mutation';
END;
$$;

REVOKE ALL ON FUNCTION guard_work_session() FROM PUBLIC;

-- Present body, now with a fixed search path; only the condition on the run's trigger is different.
CREATE OR REPLACE FUNCTION link_work_session() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  requested uuid := nullif(current_setting('app.work_session', true), '')::uuid;
BEGIN
  IF requested IS NULL THEN RETURN NEW; END IF;
  SET LOCAL app.work_session = '';
  UPDATE public.work_sessions s SET revision = revision + 1
    WHERE s.id = requested AND NOT s.closed AND s.tenant_id = NEW.tenant_id
      AND s.company_id = NEW.workspace_id AND s.owner_id = NEW.owner_user_id
      AND ((s.schedule_pipeline_id IS NULL AND NEW.trigger = 'manual')
        OR (s.schedule_pipeline_id = NEW.pipeline_id AND NEW.trigger = 'scheduled'))
      AND NEW.status = 'PENDING'
      AND EXISTS (SELECT FROM public.pipelines p JOIN public.companies c ON c.id = p.company_id
        JOIN public.company_members m ON m.company_id = c.id AND m.tenant_id = c.tenant_id
        JOIN public.users u ON u.id = m.user_id AND u.tenant_id = m.tenant_id
        WHERE p.id = NEW.pipeline_id AND c.id = s.company_id AND c.tenant_id = s.tenant_id
          AND (s.schedule_pipeline_id IS NULL OR p.trigger = 'SCHEDULED')
          AND c.status = 'ACTIVE' AND m.user_id = s.owner_id AND m.role IN ('MEMBER','OWNER')
        FOR SHARE OF p,c,m,u);
  IF NOT FOUND THEN RAISE EXCEPTION 'Invalid work session'; END IF;
  INSERT INTO public.work_session_runs VALUES (NEW.id, NEW.tenant_id, requested);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION link_work_session() FROM PUBLIC;
COMMIT;
