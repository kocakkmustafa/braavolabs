-- Schema batch 4 (ONY-06 c R1). Additive only: no table, column or row changes.
-- The signed phone decision stamps its verified channel and device on the
-- approval, in the same statement as the decision. Same signature and body as
-- 20261219115000 otherwise; CREATE OR REPLACE keeps the aicos_pairing grant.
-- guard_paired_decision (body of 20261219180800) froze every other column of a
-- p16_ approval, so it must admit exactly this stamp, and now requires it.
-- device is the verified device_credentials.device_id joined in the WHERE clause.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE OR REPLACE FUNCTION guard_paired_decision() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF left(OLD.id,4) = 'p16_' OR left(NEW.id,4) = 'p16_' THEN
    IF session_user = 'aicos_pairing' AND current_user <> session_user
       AND OLD.status = 'PENDING' AND NEW.status IN ('APPROVED','REJECTED')
       AND NEW.decided_by IS NOT NULL AND NEW.decided_at IS NOT NULL AND NEW.decided_at < OLD.expires_at
       AND NEW.consumed_at IS NULL
       -- A signed decision always carries its channel, and only the phone's.
       AND OLD.decided_channel IS NULL AND NEW.decided_channel = 'phone' AND NEW.decided_client_id IS NOT NULL
       AND (to_jsonb(OLD) - ARRAY['status','decided_by','decided_at','decided_channel','decided_client_id'])
       = (to_jsonb(NEW) - ARRAY['status','decided_by','decided_at','decided_channel','decided_client_id']) THEN RETURN NEW; END IF;
    -- Only the isolated definer may stamp consumption. No changes to the decision.
    IF session_user = 'aicos_pairing' AND current_user <> session_user
       AND OLD.status = 'APPROVED' AND OLD.consumed_at IS NULL
       AND OLD.decided_at <= NEW.consumed_at AND NEW.consumed_at < OLD.expires_at
       AND (to_jsonb(OLD) - 'consumed_at') = (to_jsonb(NEW) - 'consumed_at') THEN RETURN NEW; END IF;
    IF NEW.decided_by IS NOT NULL OR NEW.consumed_at IS NOT NULL OR NEW.status <> 'REJECTED'
       OR NEW.decided_at IS NULL OR (to_jsonb(OLD) - ARRAY['status','metadata','decided_at'])
       IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','metadata','decided_at']) THEN
      RAISE EXCEPTION 'Paired decision unavailable';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_paired_decision() FROM PUBLIC;

CREATE OR REPLACE FUNCTION commit_signed_paired_decision(target text, tenant text, recipient text, origin text, phone text,
  credential text, device text, key_ref text, action_id text, revision text, challenge text, deadline_ms bigint, choice text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  stamp timestamptz(3);
BEGIN
  IF choice IS NULL OR choice NOT IN ('APPROVED','REJECTED')
    OR NOT public.lock_paired_grant(target,tenant,recipient) THEN RETURN false; END IF;
  stamp := clock_timestamp();
  UPDATE public.approvals a SET status = choice::public."ApprovalStatus",
    decided_by = recipient, decided_at = stamp AT TIME ZONE 'UTC',
    decided_channel = 'phone', decided_client_id = device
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
