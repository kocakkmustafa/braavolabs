SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Keep existing system access for ordinary workers. A pairing connection
-- without tenant context may never use the system branch.
ALTER POLICY tenant_rls ON companies USING (
  (current_user <> 'aicos_pairing' AND current_tenant_id() IS NULL) OR tenant_id = current_tenant_id());
ALTER POLICY tenant_rls ON company_members USING (
  (current_user <> 'aicos_pairing' AND current_tenant_id() IS NULL) OR tenant_id = current_tenant_id());
ALTER POLICY tenant_rls ON pipelines USING (
  (current_user <> 'aicos_pairing' AND current_tenant_id() IS NULL) OR EXISTS (
    SELECT FROM companies c WHERE c.id = company_id AND c.tenant_id = current_tenant_id()));
ALTER POLICY tenant_rls ON runs USING (
  (current_user <> 'aicos_pairing' AND current_tenant_id() IS NULL) OR EXISTS (
    SELECT FROM pipelines p JOIN companies c ON c.id = p.company_id
      WHERE p.id = pipeline_id AND c.tenant_id = current_tenant_id()));
ALTER POLICY tenant_rls ON approvals USING (
  (current_user <> 'aicos_pairing' AND current_tenant_id() IS NULL) OR EXISTS (
    SELECT FROM runs r JOIN pipelines p ON p.id = r.pipeline_id JOIN companies c ON c.id = p.company_id
      WHERE r.id = run_id AND c.tenant_id = current_tenant_id()));

CREATE TABLE paired_approvals (
  approval_id text PRIMARY KEY REFERENCES approvals(id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  pipeline_id text NOT NULL,
  run_id text NOT NULL,
  recipient_user_id text NOT NULL,
  owner_session_id text NOT NULL REFERENCES pairing_sessions(id) ON DELETE CASCADE,
  phone_session_id text NOT NULL REFERENCES pairing_sessions(id) ON DELETE CASCADE,
  public_key text NOT NULL REFERENCES device_credentials(public_key) ON DELETE CASCADE,
  surface text NOT NULL CHECK (surface IN ('desktop','cli')),
  relay_session_id text NOT NULL CHECK (relay_session_id ~ '^[a-zA-Z0-9_:-]{1,200}$'),
  local_action_id text NOT NULL CHECK (local_action_id ~ '^[a-zA-Z0-9_:-]{1,200}$'),
  local_task_id text NOT NULL CHECK (local_task_id ~ '^[a-zA-Z0-9_:-]{1,200}$'),
  action_hash text NOT NULL CHECK (action_hash ~ '^v1:[a-f0-9]{64}$'),
  expires_at timestamptz(3) NOT NULL,
  revoked_at timestamptz(3),
  claimed_at timestamptz(3),
  UNIQUE(relay_session_id,local_action_id)
);
CREATE INDEX paired_approvals_run_id_idx ON paired_approvals(run_id);
CREATE INDEX paired_approvals_pipeline_id_idx ON paired_approvals(pipeline_id);
CREATE INDEX paired_approvals_company_id_recipient_user_id_idx ON paired_approvals(company_id,recipient_user_id);
CREATE TABLE paired_outbox (
  approval_id text PRIMARY KEY REFERENCES paired_approvals(approval_id) ON DELETE CASCADE,
  tenant_id text NOT NULL,
  device_id text NOT NULL,
  key_id text NOT NULL,
  queued_at timestamptz(3) NOT NULL DEFAULT clock_timestamp()
);
ALTER TABLE paired_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE paired_outbox ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON paired_approvals USING (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());
CREATE POLICY tenant_rls ON paired_outbox USING (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());

-- Only the original approval INSERT can consume a transaction-local
-- attestation. No API for binding an existing grant after the fact.
CREATE FUNCTION capture_paired_grant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  proof jsonb := nullif(current_setting('app.paired_grant',true),'')::jsonb;
BEGIN
  IF TG_RELID <> 'public.approvals'::regclass OR TG_OP <> 'INSERT' THEN RAISE EXCEPTION 'Invalid source'; END IF;
  IF session_user <> 'aicos_pairing' THEN
    IF proof IS NOT NULL OR left(NEW.id,4) = 'p16_' THEN RAISE EXCEPTION 'Invalid delivery issuer'; END IF;
    RETURN NEW;
  END IF;
  IF proof IS NULL OR left(NEW.id,4) <> 'p16_' OR NEW.type <> 'SPEND' THEN RAISE EXCEPTION 'Missing original grant'; END IF;
  SET LOCAL app.paired_grant = '';
  INSERT INTO public.paired_approvals
    (approval_id,tenant_id,company_id,pipeline_id,run_id,recipient_user_id,owner_session_id,phone_session_id,
     public_key,surface,relay_session_id,local_action_id,local_task_id,action_hash,expires_at)
  SELECT NEW.id,c.tenant_id,c.id,p.id,r.id,u.id,o.id,f.id,d.public_key,proof->>'surface',proof->>'relaySessionId',
    proof->>'localActionId',proof->>'localTaskId',NEW.action_hash,
    least(NEW.expires_at AT TIME ZONE 'UTC',o.expires_at,f.expires_at,r.deadline AT TIME ZONE 'UTC')
  FROM public.runs r JOIN public.pipelines p ON p.id = r.pipeline_id
  JOIN public.companies c ON c.id = p.company_id AND c.id = r.workspace_id AND c.tenant_id = r.tenant_id
  JOIN public.users u ON u.id = r.owner_user_id AND u.tenant_id = r.tenant_id
  JOIN public.company_members m ON m.user_id = u.id AND m.company_id = c.id AND m.tenant_id = r.tenant_id
  JOIN public.device_credentials d ON d.user_id = u.id AND d.tenant_id = r.tenant_id
  JOIN public.pairing_sessions o ON o.id = d.session_id AND o.user_id = u.id AND o.tenant_id = r.tenant_id
  JOIN public.pairing_sessions f ON f.id = d.phone_session AND f.user_id = u.id AND f.tenant_id = r.tenant_id
  JOIN public.pairing_intents i ON i.id = d.delegation_id AND i.public_key = d.public_key AND i.tenant_id = r.tenant_id
    AND i.user_id = u.id AND i.session_id = o.id AND i.phone_session = f.id AND i.device_id = d.device_id
    AND i.key_id = d.key_id AND i.challenge_hash = d.challenge_hash
  WHERE NEW.tenant_id = public.current_tenant_id() AND r.tenant_id = NEW.tenant_id AND r.id = NEW.run_id
    AND NEW.id = proof->>'approvalId' AND NEW.action_hash = proof->>'actionHash' AND NEW.status = 'PENDING'
    AND NEW.nonce IS NOT NULL AND NEW.expires_at > clock_timestamp() AT TIME ZONE 'UTC'
    AND NEW.consumed_at IS NULL AND NEW.decided_at IS NULL AND NEW.decided_by IS NULL
    AND r.id = proof->>'runId' AND r.tenant_id = proof->>'tenantId' AND c.id = proof->>'companyId'
    AND p.id = proof->>'pipelineId' AND u.id = proof->>'recipientUserId'
    AND o.id = proof->>'ownerSessionId' AND f.id = proof->>'phoneSessionId' AND d.public_key = proof->>'publicKey'
    AND u.email_verified_at IS NOT NULL AND u.role IN ('ADMIN','OWNER') AND c.status = 'ACTIVE'
    AND r.status = 'WAITING_APPROVAL' AND r.state = 'NEEDS_APPROVAL' AND r.completed_at IS NULL
    AND (r.deadline IS NULL OR r.deadline > clock_timestamp() AT TIME ZONE 'UTC')
    AND o.side = 'owner' AND f.side = 'phone' AND o.revoked_at IS NULL AND f.revoked_at IS NULL
    AND o.authenticated_at <= clock_timestamp() AND f.authenticated_at <= clock_timestamp()
    AND least(o.expires_at,f.expires_at) > clock_timestamp()
    AND i.decision = 'APPROVE' AND i.claimed_at <= clock_timestamp()
    AND d.enrolled_at <= clock_timestamp() AND d.revoked_at IS NULL
  FOR SHARE OF r,p,c,u,m,d,o,f,i;
  IF NOT FOUND THEN RAISE EXCEPTION 'Unverified paired grant'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION capture_paired_grant() FROM PUBLIC;
CREATE TRIGGER capture_paired_grant AFTER INSERT ON approvals FOR EACH ROW EXECUTE FUNCTION capture_paired_grant();

-- Only the narrowly scoped executor can lock a live recipient. Grant
-- row locks without granting UPDATE privileges on business tables.
CREATE FUNCTION lock_paired_grant(target text, tenant text, recipient text) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF session_user <> 'aicos_pairing' OR public.current_tenant_id() IS DISTINCT FROM tenant THEN RETURN false; END IF;
  PERFORM 1 FROM public.paired_approvals b
    JOIN public.approvals a ON a.id = b.approval_id AND a.run_id = b.run_id AND a.tenant_id = b.tenant_id AND a.action_hash = b.action_hash
    JOIN public.runs r ON r.id = b.run_id AND r.tenant_id = b.tenant_id AND r.owner_user_id = recipient AND r.workspace_id = b.company_id
    JOIN public.pipelines p ON p.id = b.pipeline_id AND p.id = r.pipeline_id AND p.company_id = b.company_id
    JOIN public.companies c ON c.id = b.company_id AND c.tenant_id = tenant AND c.status = 'ACTIVE'
    JOIN public.users u ON u.id = recipient AND u.tenant_id = tenant AND u.email_verified_at IS NOT NULL
    JOIN public.company_members m ON m.user_id = recipient AND m.company_id = c.id AND m.tenant_id = tenant
    JOIN public.device_credentials d ON d.public_key = b.public_key AND d.tenant_id = tenant AND d.user_id = recipient
    JOIN public.pairing_sessions o ON o.id = b.owner_session_id AND o.id = d.session_id
    JOIN public.pairing_sessions f ON f.id = b.phone_session_id AND f.id = d.phone_session
    JOIN public.pairing_intents i ON i.id = d.delegation_id AND i.public_key = d.public_key AND i.decision = 'APPROVE'
    WHERE b.approval_id = target AND b.tenant_id = tenant AND b.recipient_user_id = recipient
      AND b.revoked_at IS NULL AND u.role IN ('ADMIN','OWNER') AND d.revoked_at IS NULL
      AND d.enrolled_at IS NOT NULL AND i.claimed_at IS NOT NULL
      AND o.revoked_at IS NULL AND f.revoked_at IS NULL AND o.side = 'owner' AND f.side = 'phone'
      AND r.status = 'WAITING_APPROVAL' AND r.state = 'NEEDS_APPROVAL' AND r.completed_at IS NULL
      AND (r.deadline IS NULL OR r.deadline > clock_timestamp() AT TIME ZONE 'UTC')
      AND a.status = 'PENDING' AND a.nonce IS NOT NULL AND a.consumed_at IS NULL AND a.decided_at IS NULL AND a.decided_by IS NULL
      AND a.expires_at > clock_timestamp() AT TIME ZONE 'UTC' AND b.expires_at > clock_timestamp()
    FOR SHARE OF r,p,c,u,m,d,o,f,i,a FOR UPDATE OF b;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION lock_paired_grant(text,text,text) FROM PUBLIC;

-- Invalidation survives changing an owner or membership back.
CREATE FUNCTION invalidate_paired_grant() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID = 'public.runs'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp() WHERE run_id = OLD.id AND revoked_at IS NULL;
  ELSIF TG_RELID = 'public.pipelines'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp() WHERE pipeline_id = OLD.id AND revoked_at IS NULL;
  ELSIF TG_RELID = 'public.users'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp()
      WHERE recipient_user_id = OLD.id AND tenant_id = OLD.tenant_id AND revoked_at IS NULL;
  ELSIF TG_RELID = 'public.companies'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp()
      WHERE company_id = OLD.id AND revoked_at IS NULL;
  ELSIF TG_RELID = 'public.company_members'::regclass THEN
    UPDATE public.paired_approvals SET revoked_at = clock_timestamp()
      WHERE company_id = OLD.company_id AND recipient_user_id = OLD.user_id AND revoked_at IS NULL;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION invalidate_paired_grant() FROM PUBLIC;
CREATE TRIGGER invalidate_user_recipient AFTER UPDATE OF role ON users
  FOR EACH ROW WHEN (OLD.role IN ('ADMIN','OWNER') AND NEW.role NOT IN ('ADMIN','OWNER'))
  EXECUTE FUNCTION invalidate_paired_grant();
CREATE TRIGGER invalidate_company_recipient AFTER UPDATE OF tenant_id ON companies
  FOR EACH ROW WHEN (OLD.tenant_id IS DISTINCT FROM NEW.tenant_id) EXECUTE FUNCTION invalidate_paired_grant();
CREATE TRIGGER invalidate_run_recipient AFTER UPDATE ON runs
  FOR EACH ROW WHEN ((OLD.owner_user_id, OLD.workspace_id, OLD.tenant_id, OLD.pipeline_id) IS DISTINCT FROM
    (NEW.owner_user_id, NEW.workspace_id, NEW.tenant_id, NEW.pipeline_id)) EXECUTE FUNCTION invalidate_paired_grant();
CREATE TRIGGER invalidate_pipeline_recipient AFTER UPDATE OF company_id ON pipelines
  FOR EACH ROW WHEN (OLD.company_id IS DISTINCT FROM NEW.company_id) EXECUTE FUNCTION invalidate_paired_grant();
CREATE TRIGGER invalidate_membership_recipient AFTER DELETE OR UPDATE ON company_members
  FOR EACH ROW EXECUTE FUNCTION invalidate_paired_grant();
-- The only permitted write is claiming once or retiring. The recipient,
-- device and key are always copied from the enrolled database row.
CREATE FUNCTION claim_paired_delivery() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_RELID <> 'public.paired_approvals'::regclass OR TG_OP <> 'UPDATE'
    OR OLD.revoked_at IS NOT NULL THEN RAISE EXCEPTION 'Invalid delivery mutation'; END IF;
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
CREATE TRIGGER claim_paired_delivery BEFORE UPDATE ON paired_approvals
  FOR EACH ROW EXECUTE FUNCTION claim_paired_delivery();
-- A routing proof is never a decision. Until a signed decision path
-- exists, allow only system rejection (expiry/stop), never generic approval.
CREATE FUNCTION guard_paired_decision() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF left(OLD.id,4) = 'p16_' OR left(NEW.id,4) = 'p16_' THEN
    IF NEW.decided_by IS NOT NULL OR NEW.consumed_at IS NOT NULL OR NEW.status <> 'REJECTED'
       OR NEW.decided_at IS NULL OR (to_jsonb(OLD) - ARRAY['status','metadata','decided_at'])
       IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','metadata','decided_at']) THEN
      RAISE EXCEPTION 'Paired decision unavailable';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER guard_paired_decision BEFORE UPDATE ON approvals
  FOR EACH ROW EXECUTE FUNCTION guard_paired_decision();
COMMIT;
