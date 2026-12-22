-- Schema batch 4 (AJS-08 b R1). Additive only: one nullable column and one new
-- definer; three functions are replaced with the same signature and grants.
-- 20261220155500 made every revocation of a paired delivery permanent for Stop
-- as well. For Stop only, one case changes: a delivery revoked ONLY because the
-- relay host was seen to have ended still lets its signed Stop be recorded, for
-- at most 120 seconds after that. Decisions keep refusing every revoked
-- delivery (lock_paired_grant and the consume definers are not touched).
-- Any other invalidation (owner, role, membership, company, pipeline) clears the
-- mark, also when it comes after the host end, so it stays permanent for Stop.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- NOT VALID: the column is new and NULL in every existing row, so there is
-- nothing to scan; the check holds for every row written from now on.
ALTER TABLE paired_approvals
  ADD COLUMN host_ended_at TIMESTAMPTZ(3),
  ADD CONSTRAINT paired_approvals_host_ended_check
    CHECK (host_ended_at IS NULL OR (revoked_at IS NOT NULL AND host_ended_at = revoked_at)) NOT VALID;

CREATE OR REPLACE FUNCTION claim_paired_delivery() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.paired_approvals'::regclass OR TG_OP <> 'UPDATE'
    THEN RAISE EXCEPTION 'Invalid delivery mutation'; END IF;
  IF OLD.revoked_at IS NOT NULL THEN
    -- A retired delivery is frozen. Only a real invalidation after an observed
    -- host end may still take the host-end mark away, for good. The retirement
    -- time stays the first one.
    IF OLD.host_ended_at IS NULL OR NEW.host_ended_at IS NOT NULL OR NEW.revoked_at IS NULL
      OR (to_jsonb(NEW) - ARRAY['revoked_at','host_ended_at']) <> (to_jsonb(OLD) - ARRAY['revoked_at','host_ended_at'])
      THEN RAISE EXCEPTION 'Invalid delivery mutation'; END IF;
    NEW.revoked_at := OLD.revoked_at;
    RETURN NEW;
  END IF;
  IF NEW.revoked_at IS NOT NULL AND NEW.host_ended_at IS NOT NULL
    AND (to_jsonb(NEW) - ARRAY['revoked_at','host_ended_at']) = (to_jsonb(OLD) - ARRAY['revoked_at','host_ended_at']) THEN
    NEW.revoked_at := clock_timestamp();
    NEW.host_ended_at := NEW.revoked_at;
    RETURN NEW;
  END IF;
  IF NEW.revoked_at IS NOT NULL AND (to_jsonb(NEW) - 'revoked_at') = (to_jsonb(OLD) - 'revoked_at') THEN
    NEW.revoked_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.claimed_at IS NOT NULL OR NEW.claimed_at IS NULL
    OR (to_jsonb(NEW) - 'claimed_at') <> (to_jsonb(OLD) - 'claimed_at')
    OR NOT public.lock_paired_grant(OLD.approval_id, OLD.tenant_id, OLD.recipient_user_id)
    THEN RAISE EXCEPTION 'Invalid delivery claim'; END IF;
  NEW.claimed_at := clock_timestamp();
  IF NEW.claimed_at >= OLD.expires_at THEN RAISE EXCEPTION 'Expired delivery'; END IF;
  INSERT INTO public.paired_outbox(approval_id,tenant_id,device_id,key_id)
    SELECT OLD.approval_id, OLD.tenant_id, d.device_id, d.key_id
    FROM public.device_credentials d WHERE d.public_key = OLD.public_key AND d.revoked_at IS NULL;
  IF NOT FOUND THEN RAISE EXCEPTION 'Device unavailable'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION claim_paired_delivery() FROM PUBLIC;

CREATE OR REPLACE FUNCTION invalidate_paired_grant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID = 'public.runs'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp(), host_ended_at = NULL WHERE run_id = OLD.id AND (revoked_at IS NULL OR host_ended_at IS NOT NULL);
  ELSIF TG_RELID = 'public.pipelines'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp(), host_ended_at = NULL WHERE pipeline_id = OLD.id AND (revoked_at IS NULL OR host_ended_at IS NOT NULL);
  ELSIF TG_RELID = 'public.users'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp(), host_ended_at = NULL
      WHERE recipient_user_id = OLD.id AND tenant_id = OLD.tenant_id AND (revoked_at IS NULL OR host_ended_at IS NOT NULL);
  ELSIF TG_RELID = 'public.companies'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp(), host_ended_at = NULL
      WHERE company_id = OLD.id AND (revoked_at IS NULL OR host_ended_at IS NOT NULL);
  ELSIF TG_RELID = 'public.company_members'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp(), host_ended_at = NULL
      WHERE company_id = OLD.company_id AND recipient_user_id = OLD.user_id AND (revoked_at IS NULL OR host_ended_at IS NOT NULL);
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION invalidate_paired_grant() FROM PUBLIC;

-- The pairing executor retires a delivery whose host it saw end. aicos_pairing
-- has no UPDATE on host_ended_at: this definer is the only way to set the mark.
-- False when the delivery is unknown, foreign or already retired.
-- EXECUTE: packages/db/scripts/paired-delivery-grants.sql.
CREATE FUNCTION public.end_paired_delivery(target text, tenant text, recipient text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF session_user <> 'aicos_pairing' OR tenant IS NULL
    OR public.current_tenant_id() IS DISTINCT FROM tenant THEN RETURN false; END IF;
  UPDATE public.paired_approvals SET revoked_at = clock_timestamp(), host_ended_at = clock_timestamp()
    WHERE approval_id = target AND tenant_id = tenant AND recipient_user_id = recipient AND revoked_at IS NULL;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION public.end_paired_delivery(text,text,text) FROM PUBLIC;

-- Body of 20261220155500; only the revoked_at condition differs.
CREATE OR REPLACE FUNCTION public.commit_signed_paired_stop(tenant text, recipient text, origin text, phone text,
  credential text, device text, key_ref text, target_run text, relay text, challenge text, deadline_ms bigint)
RETURNS uuid LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  stamp timestamptz(3);
  company text;
  deadline timestamptz(3);
  out_id uuid;
BEGIN
  IF session_user <> 'aicos_pairing' OR public.current_tenant_id() IS DISTINCT FROM tenant
    OR origin IS NULL OR phone IS NULL OR origin = phone OR deadline_ms IS NULL
    OR challenge IS NULL OR challenge !~ '^[A-Za-z0-9_-]{32}$' THEN RETURN NULL; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(tenant || '|' || target_run || '|' || relay, 4081));
  stamp := clock_timestamp();
  deadline := to_timestamp(deadline_ms / 1000.0);
  -- Short-lived, phone-chosen nonce: bound freshness, uniqueness below.
  IF deadline <= stamp OR deadline > stamp + interval '120 seconds' THEN RETURN NULL; END IF;
  SELECT b.company_id INTO company FROM public.paired_approvals b
    JOIN public.runs r ON r.id = b.run_id AND r.tenant_id = b.tenant_id AND r.owner_user_id = recipient AND r.workspace_id = b.company_id
      AND r.pipeline_id = b.pipeline_id
    JOIN public.companies c ON c.id = b.company_id AND c.tenant_id = tenant AND c.status = 'ACTIVE'
    JOIN public.users u ON u.id = recipient AND u.tenant_id = tenant AND u.email_verified_at IS NOT NULL
    JOIN public.company_members m ON m.user_id = recipient AND m.company_id = c.id AND m.tenant_id = tenant
    JOIN public.device_credentials d ON d.public_key = b.public_key AND d.tenant_id = tenant AND d.user_id = recipient
    JOIN public.pairing_sessions o ON o.id = b.owner_session_id AND o.id = d.session_id
    JOIN public.pairing_sessions f ON f.id = b.phone_session_id AND f.id = d.phone_session
    JOIN public.paired_outbox q ON q.approval_id = b.approval_id AND q.tenant_id = b.tenant_id
      AND q.device_id = d.device_id AND q.key_id = d.key_id
    JOIN public.pairing_intents i ON i.id = d.delegation_id AND i.public_key = d.public_key
    WHERE b.tenant_id = tenant AND b.recipient_user_id = recipient AND b.run_id = target_run
      AND b.relay_session_id = relay AND b.owner_session_id = origin AND b.phone_session_id = phone
      AND b.public_key = credential AND d.device_id = device AND d.key_id = key_ref
      AND b.claimed_at IS NOT NULL AND b.claimed_at <= stamp
      AND (b.revoked_at IS NULL OR (b.host_ended_at = b.revoked_at AND b.revoked_at > stamp - interval '120 seconds'))
      AND (r.completed_at IS NULL OR r.completed_at > stamp - interval '120 seconds')
      AND i.decision = 'APPROVE' AND i.claimed_at IS NOT NULL
      AND u.role IN ('ADMIN','OWNER') AND d.revoked_at IS NULL AND d.enrolled_at IS NOT NULL AND d.enrolled_at <= stamp
      AND o.revoked_at IS NULL AND f.revoked_at IS NULL AND o.side = 'owner' AND f.side = 'phone'
      AND o.user_id = recipient AND f.user_id = recipient AND o.tenant_id = tenant AND f.tenant_id = tenant
      AND o.authenticated_at <= stamp AND f.authenticated_at <= stamp AND least(o.expires_at, f.expires_at) > stamp
    ORDER BY b.approval_id LIMIT 1
    -- KEY SHARE on the run so a legacy kill or worker progress UPDATE never waits.
    FOR KEY SHARE OF r FOR SHARE OF c, u, m, d, o, f, i;
  IF company IS NULL THEN RETURN NULL; END IF;
  INSERT INTO paired_audit.stops (tenant_id, company_id, actor_id, owner_session_id, phone_session_id,
    device_id, key_id, public_key, run_id, relay_session_id, nonce, expires_at, stopped_at)
  VALUES (tenant, company, recipient, origin, phone, device, key_ref, credential, target_run, relay,
    challenge, deadline, stamp)
  ON CONFLICT DO NOTHING
  RETURNING receipt_id INTO out_id;
  RETURN out_id; -- NULL on replay (same relay or nonce): never a second receipt.
END;
$$;
REVOKE ALL ON FUNCTION public.commit_signed_paired_stop(text,text,text,text,text,text,text,text,text,text,bigint) FROM PUBLIC;
COMMIT;
