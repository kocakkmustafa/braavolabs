SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;

-- Outside public (including its blanket runtime grants). No cascading FKs:
-- a logout, key retirement or run deletion must not erase committed evidence.
CREATE SCHEMA paired_audit;
REVOKE ALL ON SCHEMA paired_audit FROM PUBLIC;
CREATE TABLE paired_audit.decisions (
  approval_id text PRIMARY KEY,
  receipt_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  actor_id text NOT NULL,
  owner_session_id text NOT NULL,
  phone_session_id text NOT NULL CHECK (phone_session_id <> owner_session_id),
  device_id text NOT NULL,
  key_id text NOT NULL,
  public_key text NOT NULL,
  run_id text NOT NULL,
  relay_session_id text NOT NULL,
  local_task_id text NOT NULL,
  local_action_id text NOT NULL,
  action_hash text NOT NULL,
  nonce text NOT NULL,
  expires_at timestamptz(3) NOT NULL,
  decision text NOT NULL CHECK (decision IN ('APPROVED','REJECTED')),
  decided_at timestamptz(3) NOT NULL CHECK (decided_at < expires_at)
);
REVOKE ALL ON paired_audit.decisions FROM PUBLIC;
CREATE FUNCTION paired_audit.immutable() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'Immutable paired decision';
END;
$$;
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON paired_audit.decisions
  FOR EACH STATEMENT EXECUTE FUNCTION paired_audit.immutable();

-- Old executors verified the phone as the signed subject. Fail closed during rollout.
CREATE OR REPLACE FUNCTION commit_paired_decision(target text, tenant text, recipient text, phone text,
  credential text, action_id text, revision text, challenge text, deadline_ms bigint, choice text)
RETURNS boolean LANGUAGE sql SET search_path = pg_catalog AS $$ SELECT false $$;

-- The isolated executor verifies ES256. Recheck its signed origin and the
-- independently authenticated phone against the locked delegation at claim.
CREATE FUNCTION commit_signed_paired_decision(target text, tenant text, recipient text, origin text, phone text,
  credential text, device text, key_ref text, action_id text, revision text, challenge text, deadline_ms bigint, choice text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  stamp timestamptz(3);
BEGIN
  IF choice IS NULL OR choice NOT IN ('APPROVED','REJECTED')
    OR NOT public.lock_paired_grant(target,tenant,recipient) THEN RETURN false; END IF;
  stamp := clock_timestamp();
  UPDATE public.approvals a SET status = choice::public."ApprovalStatus",
    decided_by = recipient, decided_at = stamp AT TIME ZONE 'UTC'
  FROM public.paired_approvals b
    JOIN public.pairing_sessions o ON o.id = b.owner_session_id
    JOIN public.pairing_sessions f ON f.id = b.phone_session_id
    JOIN public.paired_outbox q ON q.approval_id = b.approval_id AND q.tenant_id = b.tenant_id
    JOIN public.device_credentials d ON d.public_key = b.public_key AND d.device_id = q.device_id AND d.key_id = q.key_id
  WHERE a.id = target AND b.approval_id = a.id AND b.tenant_id = tenant AND b.recipient_user_id = recipient
    AND o.id = origin AND f.id = phone AND origin <> phone
    AND o.user_id = recipient AND f.user_id = recipient AND o.tenant_id = tenant AND f.tenant_id = tenant
    AND o.authenticated_at <= stamp AND f.authenticated_at <= stamp AND least(o.expires_at,f.expires_at) > stamp
    AND d.device_id = device AND d.key_id = key_ref AND d.enrolled_at <= stamp
    AND b.public_key = credential AND b.local_action_id = action_id AND b.action_hash = revision
    AND b.review_json IS NOT NULL AND b.claimed_at <= stamp AND b.revoked_at IS NULL
    AND b.expires_at = a.expires_at AT TIME ZONE 'UTC'
    AND extract(epoch FROM b.expires_at)*1000 = deadline_ms AND b.expires_at > stamp
    AND a.nonce = challenge AND a.status = 'PENDING' AND a.consumed_at IS NULL;
  IF NOT FOUND THEN RETURN false; END IF;

  INSERT INTO paired_audit.decisions (approval_id, tenant_id, actor_id, owner_session_id, phone_session_id,
    device_id, key_id, public_key, run_id, relay_session_id, local_task_id, local_action_id, action_hash,
    nonce, expires_at, decision, decided_at)
  SELECT b.approval_id, b.tenant_id, b.recipient_user_id, b.owner_session_id, b.phone_session_id,
    device, key_ref, b.public_key, b.run_id, b.relay_session_id, b.local_task_id, b.local_action_id, b.action_hash,
    challenge, b.expires_at, choice, stamp
  FROM public.paired_approvals b WHERE b.approval_id = target AND b.tenant_id = tenant;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing paired audit'; END IF;
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION commit_signed_paired_decision(text,text,text,text,text,text,text,text,text,text,text,bigint,text) FROM PUBLIC;
COMMIT;
