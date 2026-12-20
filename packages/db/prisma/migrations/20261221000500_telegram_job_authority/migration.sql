-- Schema batch (AJS-10). Additive only. No route, transport or writer here.
-- Durable store for the Telegram account link, the verified private update and
-- the independent one-job phone consent, so the production `take` adapter can
-- consume an update and its consent once, under one tenant transaction.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE telegram_links (
  tenant_id TEXT NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  bot_id TEXT NOT NULL CHECK (bot_id ~ '^[1-9][0-9]{0,15}$'),
  chat_id TEXT NOT NULL CHECK (chat_id ~ '^[1-9][0-9]{0,15}$'),
  sender_id TEXT NOT NULL CHECK (sender_id ~ '^[1-9][0-9]{0,15}$'),
  user_id TEXT NOT NULL,
  phone_session_id TEXT NOT NULL,
  verified_at TIMESTAMPTZ(3) NOT NULL,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  revoked_at TIMESTAMPTZ(3),
  CONSTRAINT telegram_links_pkey PRIMARY KEY (id),
  CONSTRAINT telegram_links_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT telegram_links_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CHECK (expires_at > verified_at)
);
CREATE UNIQUE INDEX telegram_links_tenant_id_id_key ON telegram_links(tenant_id, id);
-- One live link per bot chat across all tenants, so an incoming update routes
-- to exactly one tenant. A relink is a new row after the old one is revoked.
CREATE UNIQUE INDEX telegram_links_live_chat ON telegram_links(bot_id, chat_id) WHERE revoked_at IS NULL;
CREATE INDEX telegram_links_user_id_idx ON telegram_links(user_id);
ALTER TABLE telegram_links ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON telegram_links USING (tenant_id = current_tenant_id());

CREATE TABLE telegram_updates (
  tenant_id TEXT NOT NULL,
  bot_id TEXT NOT NULL CHECK (bot_id ~ '^[1-9][0-9]{0,15}$'),
  update_id TEXT NOT NULL CHECK (update_id ~ '^[A-Za-z0-9_:-]{1,200}$'),
  link_id UUID NOT NULL,
  chat_type TEXT NOT NULL CHECK (chat_type IN ('private','group','supergroup','channel')),
  issued_at TIMESTAMPTZ(3) NOT NULL,
  received_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 4000),
  operation TEXT NOT NULL CHECK (operation IN ('CREATE_JOB','STATUS','APPROVED','REJECTED')),
  company_id TEXT NOT NULL,
  task_id TEXT,
  approval_id TEXT,
  consumed_at TIMESTAMPTZ(3),
  outcome TEXT CHECK (outcome IS NULL OR outcome ~ '^[a-z][a-z0-9_.-]{0,63}$'),
  CONSTRAINT telegram_updates_pkey PRIMARY KEY (tenant_id, bot_id, update_id),
  CONSTRAINT telegram_updates_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT telegram_updates_tenant_id_link_id_fkey FOREIGN KEY (tenant_id, link_id)
    REFERENCES telegram_links(tenant_id, id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CHECK (outcome IS NULL OR consumed_at IS NOT NULL)
);
CREATE INDEX telegram_updates_tenant_id_link_id_idx ON telegram_updates(tenant_id, link_id);
ALTER TABLE telegram_updates ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON telegram_updates USING (tenant_id = current_tenant_id());

CREATE TABLE telegram_job_consents (
  tenant_id TEXT NOT NULL,
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  link_id UUID NOT NULL,
  bot_id TEXT NOT NULL,
  update_id TEXT NOT NULL,
  company_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  phone_user_id TEXT NOT NULL,
  phone_session_id TEXT NOT NULL,
  message_digest TEXT NOT NULL CHECK (message_digest ~ '^[a-f0-9]{64}$'),
  plan_hash TEXT NOT NULL CHECK (plan_hash ~ '^v1:[a-f0-9]{64}$'),
  confirmed_at TIMESTAMPTZ(3) NOT NULL,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  revoked_at TIMESTAMPTZ(3),
  consumed_at TIMESTAMPTZ(3),
  CONSTRAINT telegram_job_consents_pkey PRIMARY KEY (id),
  CONSTRAINT telegram_job_consents_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT telegram_job_consents_tenant_id_link_id_fkey FOREIGN KEY (tenant_id, link_id)
    REFERENCES telegram_links(tenant_id, id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT telegram_job_consents_tenant_id_bot_id_update_id_fkey FOREIGN KEY (tenant_id, bot_id, update_id)
    REFERENCES telegram_updates(tenant_id, bot_id, update_id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CHECK (expires_at > confirmed_at)
);
-- One consent per update.
CREATE UNIQUE INDEX telegram_job_consents_tenant_id_bot_id_update_id_key ON telegram_job_consents(tenant_id, bot_id, update_id);
CREATE INDEX telegram_job_consents_tenant_id_link_id_idx ON telegram_job_consents(tenant_id, link_id);
ALTER TABLE telegram_job_consents ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON telegram_job_consents USING (tenant_id = current_tenant_id());

-- Same-tenant and cross-row bindings, checked under the caller's RLS (a row of
-- another tenant is invisible, so the check fails closed). Facts never change,
-- so the bindings hold for the row's lifetime.
CREATE FUNCTION guard_telegram_binding() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_TABLE_NAME = 'telegram_links' THEN
    PERFORM 1 FROM public.users WHERE id = NEW.user_id AND tenant_id = NEW.tenant_id;
  ELSIF TG_TABLE_NAME = 'telegram_updates' THEN
    PERFORM 1 FROM public.telegram_links l
      WHERE l.tenant_id = NEW.tenant_id AND l.id = NEW.link_id AND l.bot_id = NEW.bot_id;
  ELSE
    -- The consent names exactly the update's link, company and task, and the
    -- confirming phone user and session are the linked account's.
    PERFORM 1 FROM public.telegram_updates u JOIN public.telegram_links l
        ON l.tenant_id = u.tenant_id AND l.id = u.link_id AND l.bot_id = u.bot_id
      WHERE u.tenant_id = NEW.tenant_id AND u.bot_id = NEW.bot_id AND u.update_id = NEW.update_id
        AND u.link_id = NEW.link_id AND u.company_id = NEW.company_id AND u.task_id = NEW.task_id
        AND l.user_id = NEW.phone_user_id AND l.phone_session_id = NEW.phone_session_id;
  END IF;
  IF NOT FOUND THEN RAISE EXCEPTION 'unbound telegram fact'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_telegram_binding() FROM PUBLIC;
CREATE TRIGGER telegram_link_binding BEFORE INSERT ON telegram_links
  FOR EACH ROW EXECUTE FUNCTION guard_telegram_binding();
CREATE TRIGGER telegram_update_binding BEFORE INSERT ON telegram_updates
  FOR EACH ROW EXECUTE FUNCTION guard_telegram_binding();
CREATE TRIGGER telegram_consent_binding BEFORE INSERT ON telegram_job_consents
  FOR EACH ROW EXECUTE FUNCTION guard_telegram_binding();

-- Facts never change after insert. Only the named columns move, each once,
-- from NULL to a value: link revoked_at; update consumed_at then outcome;
-- consent revoked_at and consumed_at. received_at is database time.
CREATE FUNCTION guard_telegram_fact() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
DECLARE
  o jsonb;
  n jsonb;
  c text;
BEGIN
  IF TG_OP = 'INSERT' THEN
    FOREACH c IN ARRAY TG_ARGV LOOP
      IF to_jsonb(NEW) ->> c IS NOT NULL THEN RAISE EXCEPTION 'invalid initial telegram fact'; END IF;
    END LOOP;
    IF TG_TABLE_NAME = 'telegram_updates' THEN NEW.received_at := clock_timestamp(); END IF;
    RETURN NEW;
  END IF;
  o := to_jsonb(OLD);
  n := to_jsonb(NEW);
  IF (o - TG_ARGV) IS DISTINCT FROM (n - TG_ARGV) THEN RAISE EXCEPTION 'immutable telegram fact'; END IF;
  FOREACH c IN ARRAY TG_ARGV LOOP
    IF o ->> c IS NOT NULL AND (n ->> c) IS DISTINCT FROM (o ->> c) THEN
      RAISE EXCEPTION 'immutable telegram fact';
    END IF;
  END LOOP;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_telegram_fact() FROM PUBLIC;
CREATE TRIGGER telegram_link_fact BEFORE INSERT OR UPDATE ON telegram_links
  FOR EACH ROW EXECUTE FUNCTION guard_telegram_fact('revoked_at');
CREATE TRIGGER telegram_update_fact BEFORE INSERT OR UPDATE ON telegram_updates
  FOR EACH ROW EXECUTE FUNCTION guard_telegram_fact('consumed_at', 'outcome');
CREATE TRIGGER telegram_consent_fact BEFORE INSERT OR UPDATE ON telegram_job_consents
  FOR EACH ROW EXECUTE FUNCTION guard_telegram_fact('revoked_at', 'consumed_at');
CREATE TRIGGER retain_telegram_link BEFORE DELETE ON telegram_links
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('users', 'user_id');
CREATE TRIGGER retain_telegram_update BEFORE DELETE ON telegram_updates
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('telegram_links', 'link_id');
CREATE TRIGGER retain_telegram_consent BEFORE DELETE ON telegram_job_consents
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('telegram_links', 'link_id');
COMMIT;
