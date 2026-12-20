-- Schema batch (EK1-04). Additive only. (MAL-01 request 2, run-less holds, is not this.)
-- Conversation calls (mobile and desktop chat, research cascade) run outside any
-- run. Each provider attempt is recorded once under a server-issued
-- conversation, so a conversation total can be matched without double counting.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE conversations (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  closed_at TIMESTAMPTZ(3),
  CONSTRAINT conversations_pkey PRIMARY KEY (id),
  CONSTRAINT conversations_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX conversations_tenant_id_id_key ON conversations(tenant_id, id);
CREATE INDEX conversations_tenant_id_owner_user_id_idx ON conversations(tenant_id, owner_user_id);
ALTER TABLE conversations ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON conversations USING (tenant_id = current_tenant_id());

CREATE TABLE conversation_calls (
  tenant_id TEXT NOT NULL,
  call_id TEXT NOT NULL CHECK (call_id ~ '^[A-Za-z0-9_:.-]{1,200}$'),
  conversation_id UUID NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL,
  actual_micros BIGINT CHECK (actual_micros >= 0),
  input_tokens INTEGER CHECK (input_tokens >= 0),
  output_tokens INTEGER CHECK (output_tokens >= 0),
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  closed_at TIMESTAMPTZ(3),
  CONSTRAINT conversation_calls_pkey PRIMARY KEY (tenant_id, call_id),
  CONSTRAINT conversation_calls_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  -- Same tenant as the conversation. Spend records: a conversation and its calls
  -- go only with the tenant's erasure (no user FK, so a user deletion keeps them;
  -- owner_user_id is an opaque id, checked against the tenant at insert).
  CONSTRAINT conversation_calls_tenant_id_conversation_id_fkey FOREIGN KEY (tenant_id, conversation_id)
    REFERENCES conversations(tenant_id, id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CHECK ((state = 'open' AND actual_micros IS NULL AND closed_at IS NULL) OR
         (state = 'cancelled' AND actual_micros IS NULL AND closed_at IS NOT NULL) OR
         (state = 'settled' AND actual_micros IS NOT NULL AND closed_at IS NOT NULL))
);
CREATE INDEX conversation_calls_tenant_id_conversation_id_idx ON conversation_calls(tenant_id, conversation_id);
ALTER TABLE conversation_calls ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON conversation_calls USING (tenant_id = current_tenant_id());

-- A conversation only ever closes, once, at database time.
CREATE FUNCTION guard_conversation() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.closed_at IS NOT NULL THEN RAISE EXCEPTION 'invalid initial conversation'; END IF;
    PERFORM 1 FROM public.users WHERE id = NEW.owner_user_id AND tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown conversation owner'; END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.closed_at IS NOT NULL OR NEW.closed_at IS NULL OR
     (to_jsonb(NEW) - 'closed_at') IS DISTINCT FROM (to_jsonb(OLD) - 'closed_at') THEN
    RAISE EXCEPTION 'invalid conversation transition';
  END IF;
  NEW.closed_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_conversation() FROM PUBLIC;
CREATE TRIGGER conversation_transition BEFORE INSERT OR UPDATE ON conversations
  FOR EACH ROW EXECUTE FUNCTION guard_conversation();

-- A call opens only on an open conversation (share-locked, so a concurrent
-- close serializes with it) and closes exactly once: no reopen, no edit after close.
CREATE FUNCTION guard_conversation_call() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.state <> 'open' THEN RAISE EXCEPTION 'invalid initial conversation call'; END IF;
    PERFORM 1 FROM public.conversations c
      WHERE c.tenant_id = NEW.tenant_id AND c.id = NEW.conversation_id AND c.closed_at IS NULL FOR SHARE;
    IF NOT FOUND THEN RAISE EXCEPTION 'closed or unknown conversation'; END IF;
    NEW.created_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.state <> 'open' OR NEW.state = 'open' OR
     (to_jsonb(NEW) - ARRAY['state','actual_micros','input_tokens','output_tokens','closed_at']) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['state','actual_micros','input_tokens','output_tokens','closed_at']) THEN
    RAISE EXCEPTION 'invalid conversation call transition';
  END IF;
  NEW.closed_at := clock_timestamp();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_conversation_call() FROM PUBLIC;
CREATE TRIGGER conversation_call_transition BEFORE INSERT OR UPDATE ON conversation_calls
  FOR EACH ROW EXECUTE FUNCTION guard_conversation_call();
CREATE TRIGGER retain_conversation BEFORE DELETE ON conversations
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row();
CREATE TRIGGER retain_conversation_call BEFORE DELETE ON conversation_calls
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('conversations', 'conversation_id');
COMMIT;
