SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE mcp_run_actors (
  run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE SET NULL
);
ALTER TABLE mcp_run_actors ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON mcp_run_actors USING (tenant_id = current_tenant_id());

-- Only a fresh run INSERT may create a marker. Never infer from a later
-- assignment. Keep the marker (without personal identity) after user erasure.
CREATE FUNCTION record_mcp_initiator() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  actor TEXT := nullif(current_setting('app.mcp_initiator', true), '');
BEGIN
  IF actor IS NOT NULL THEN
    IF NEW.trigger <> 'manual' OR NEW.status <> 'PENDING' OR
       NEW.owner_user_id IS DISTINCT FROM actor OR NOT EXISTS (
         SELECT 1 FROM users WHERE id = actor AND tenant_id = NEW.tenant_id
       ) THEN RAISE EXCEPTION 'Invalid MCP initiator'; END IF;
    INSERT INTO mcp_run_actors(run_id, tenant_id, user_id) VALUES (NEW.id, NEW.tenant_id, actor);
    SET LOCAL app.mcp_initiator = '';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER record_mcp_actor AFTER INSERT ON runs
  FOR EACH ROW EXECUTE FUNCTION record_mcp_initiator();

CREATE FUNCTION guard_mcp_initiator() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' AND pg_trigger_depth() = 2 THEN RETURN NEW; END IF;
  IF pg_trigger_depth() > 1 THEN
    IF TG_OP = 'DELETE' AND (NOT EXISTS (SELECT 1 FROM runs WHERE id = OLD.run_id)
       OR NOT EXISTS (SELECT 1 FROM tenants WHERE id = OLD.tenant_id))
      THEN RETURN OLD; END IF;
    IF TG_OP = 'UPDATE' AND NEW.user_id IS NULL AND NEW.run_id = OLD.run_id
       AND NEW.tenant_id = OLD.tenant_id AND NOT EXISTS (SELECT 1 FROM users WHERE id = OLD.user_id)
      THEN RETURN NEW; END IF;
  END IF;
  RAISE EXCEPTION 'MCP initiator is immutable';
END;
$$;
CREATE TRIGGER mcp_initiator_immutable BEFORE INSERT OR UPDATE OR DELETE ON mcp_run_actors
  FOR EACH ROW EXECUTE FUNCTION guard_mcp_initiator();
COMMIT;
