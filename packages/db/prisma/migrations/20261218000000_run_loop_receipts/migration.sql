SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Each receipt is the counter snapshot after exactly one admitted event.
CREATE TABLE run_loop_receipts (
  tenant_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  event_id TEXT NOT NULL CHECK (event_id ~ '^[0-9a-f]{64}$'),
  binding TEXT NOT NULL CHECK (binding ~ '^[0-9a-f]{64}$'),
  kind TEXT NOT NULL CHECK (kind IN ('turn','agent_message')),
  sequence BIGINT NOT NULL CHECK (sequence > 0),
  turns BIGINT NOT NULL CHECK (turns >= 0),
  agent_messages BIGINT NOT NULL CHECK (agent_messages >= 0),
  max_turns BIGINT NOT NULL CHECK (max_turns >= turns),
  max_agent_messages BIGINT NOT NULL CHECK (max_agent_messages >= agent_messages),
  CHECK (sequence = turns + agent_messages),
  PRIMARY KEY (tenant_id,run_id,event_id)
);
CREATE UNIQUE INDEX run_loop_receipts_tenant_id_run_id_sequence_key
  ON run_loop_receipts(tenant_id,run_id,sequence);
ALTER TABLE run_loop_receipts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON run_loop_receipts USING (tenant_id = current_tenant_id());
-- A direct insert cannot rewind a counter, skip an ordinal or raise a ceiling.
CREATE FUNCTION guard_run_loop_receipt() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  previous public.run_loop_receipts%ROWTYPE;
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF pg_trigger_depth() < 2 OR EXISTS (SELECT 1 FROM public.runs WHERE id = OLD.run_id) THEN
      RAISE EXCEPTION 'retained loop receipt';
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'UPDATE' OR NOT EXISTS (
    SELECT 1 FROM public.runs r JOIN public.pipelines p ON p.id = r.pipeline_id
      JOIN public.companies c ON c.id = p.company_id
      WHERE r.id = NEW.run_id AND c.tenant_id = NEW.tenant_id AND r.status = 'RUNNING'
  ) THEN
    RAISE EXCEPTION 'invalid loop receipt';
  END IF;
  IF NEW.sequence > 1 THEN
    SELECT * INTO previous FROM public.run_loop_receipts
      WHERE tenant_id = NEW.tenant_id AND run_id = NEW.run_id AND sequence = NEW.sequence - 1;
    IF NOT FOUND OR previous.max_turns <> NEW.max_turns OR previous.max_agent_messages <> NEW.max_agent_messages THEN
      RAISE EXCEPTION 'invalid loop predecessor';
    END IF;
  END IF;
  IF NEW.turns <> COALESCE(previous.turns, 0) + (NEW.kind = 'turn')::int OR
     NEW.agent_messages <> COALESCE(previous.agent_messages, 0) + (NEW.kind = 'agent_message')::int THEN
    RAISE EXCEPTION 'invalid loop counters';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER advance_run_loop BEFORE INSERT OR UPDATE OR DELETE ON run_loop_receipts
  FOR EACH ROW EXECUTE FUNCTION guard_run_loop_receipt();
COMMIT;
