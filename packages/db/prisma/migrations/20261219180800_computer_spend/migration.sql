SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE OR REPLACE FUNCTION guard_paired_decision() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF left(OLD.id,4) = 'p16_' OR left(NEW.id,4) = 'p16_' THEN
    IF session_user = 'aicos_pairing' AND current_user <> session_user
       AND OLD.status = 'PENDING' AND NEW.status IN ('APPROVED','REJECTED')
       AND NEW.decided_by IS NOT NULL AND NEW.decided_at IS NOT NULL AND NEW.decided_at < OLD.expires_at
       AND NEW.consumed_at IS NULL AND (to_jsonb(OLD) - ARRAY['status','decided_by','decided_at'])
       = (to_jsonb(NEW) - ARRAY['status','decided_by','decided_at']) THEN RETURN NEW; END IF;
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

-- The approval run waits. The executing run must remain independently
-- active. Its unique assignment id and session revision are signed input.
CREATE FUNCTION public.consume_computer_click(tenant text, actor text, target text,
  review text, computer uuid, connection_ref uuid) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET join_collapse_limit = 1 SET jit = off AS $$
DECLARE
  stamp timestamptz(3);
  horizon timestamptz;
  body jsonb;
BEGIN
  IF session_user <> 'aicos_pairing' OR public.current_tenant_id() IS DISTINCT FROM tenant
    OR octet_length(review) > 65536 THEN RETURN NULL; END IF;
  body := review::jsonb;
  PERFORM 1 FROM public.paired_approvals WHERE approval_id = target AND tenant_id = tenant
    AND recipient_user_id = actor AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT least(b.expires_at,o.expires_at,f.expires_at,x.expires_at,
    r.deadline AT TIME ZONE 'UTC',h.deadline AT TIME ZONE 'UTC') INTO horizon
  FROM public.paired_approvals b
  JOIN public.approvals a ON a.id = b.approval_id AND a.run_id = b.run_id AND a.tenant_id = tenant
  JOIN paired_audit.decisions signed ON signed.approval_id = a.id AND signed.tenant_id = tenant
    AND signed.actor_id = actor AND signed.decision = 'APPROVED' AND signed.nonce = a.nonce
    AND signed.decided_at = a.decided_at AT TIME ZONE 'UTC' AND signed.expires_at = b.expires_at
    AND signed.action_hash = b.action_hash AND signed.run_id = b.run_id
    AND signed.owner_session_id = b.owner_session_id AND signed.phone_session_id = b.phone_session_id
    AND signed.public_key = b.public_key AND signed.relay_session_id = b.relay_session_id
    AND signed.local_action_id = b.local_action_id AND signed.local_task_id = b.local_task_id
  JOIN public.runs r ON r.id = b.run_id AND r.tenant_id = tenant AND r.owner_user_id = actor AND r.workspace_id = b.company_id
  JOIN public.pipelines p ON p.id = b.pipeline_id AND p.id = r.pipeline_id AND p.company_id = b.company_id
  JOIN public.companies c ON c.id = b.company_id AND c.tenant_id = tenant AND c.status = 'ACTIVE'
  JOIN public.users u ON u.id = actor AND u.tenant_id = tenant AND u.email_verified_at IS NOT NULL
  JOIN public.company_members m ON m.user_id = actor AND m.company_id = c.id AND m.tenant_id = tenant
  JOIN public.device_credentials d ON d.public_key = b.public_key AND d.tenant_id = tenant AND d.user_id = actor
    AND d.device_id = signed.device_id AND d.key_id = signed.key_id
  JOIN public.pairing_sessions o ON o.id = b.owner_session_id AND o.id = d.session_id AND o.tenant_id = tenant AND o.user_id = actor
  JOIN public.pairing_sessions f ON f.id = b.phone_session_id AND f.id = d.phone_session AND f.tenant_id = tenant AND f.user_id = actor
  JOIN public.pairing_intents i ON i.id = d.delegation_id AND i.public_key = d.public_key AND i.decision = 'APPROVE'
  JOIN public.execution_assignments x ON x.id::text = b.local_task_id AND x.tenant_id = tenant AND x.user_id = actor
    AND x.computer_id = computer AND x.connection_id = connection_ref AND x.sequence > 0 AND NOT x.ended
  JOIN public.runs h ON h.id = x.run_id AND h.tenant_id = tenant AND h.owner_user_id = actor AND h.workspace_id = c.id
    AND h.pipeline_id = p.id AND h.status = 'RUNNING' AND (h.state IS NULL OR h.state = 'RUNNING') AND h.completed_at IS NULL
  JOIN public.run_steps s ON s.id = x.step_id AND s.run_id = h.id AND s.started_at AT TIME ZONE 'UTC' = x.attempt
    AND s.status = 'RUNNING' AND s.completed_at IS NULL
  JOIN public.work_session_runs l ON l.run_id = h.id AND l.tenant_id = tenant AND l.session_id = x.session_id
  JOIN public.work_sessions w ON w.id = l.session_id AND w.owner_id = actor AND w.tenant_id = tenant
    AND w.company_id = c.id AND w.revision = x.revision AND NOT w.closed
  WHERE b.approval_id = target AND b.tenant_id = tenant AND b.recipient_user_id = actor
    AND b.surface = 'desktop' AND b.claimed_at IS NOT NULL AND b.revoked_at IS NULL
    AND u.role IN ('ADMIN','OWNER') AND m.role IN ('MEMBER','OWNER') AND d.revoked_at IS NULL
    AND d.enrolled_at <= signed.decided_at AND i.claimed_at <= signed.decided_at
    AND o.revoked_at IS NULL AND f.revoked_at IS NULL AND o.side = 'owner' AND f.side = 'phone'
    AND o.authenticated_at <= signed.decided_at AND f.authenticated_at <= signed.decided_at
    AND r.status = 'WAITING_APPROVAL' AND r.state = 'NEEDS_APPROVAL' AND r.completed_at IS NULL
    AND left(r.id,5) <> 'pr16_' AND left(h.id,5) <> 'pr16_'
    AND a.status = 'APPROVED' AND a.consumed_at IS NULL AND a.decided_by = actor
    AND a.expires_at AT TIME ZONE 'UTC' = b.expires_at AND a.action_hash = b.action_hash
    AND b.review_json = review AND body->>'toolName' = 'computer.click.v1' AND body->>'type' = 'SPEND'
    AND body->>'tenantId' = tenant AND body->>'runId' = r.id AND body->'amountUsd' = 'null'::jsonb
    AND body#>>'{input,op}' = 'click' AND body#>>'{input,localTaskId}' = b.local_task_id
    AND body#>>'{input,relaySessionId}' = b.relay_session_id AND body#>>'{input,localActionId}' = b.local_action_id
    AND body#>>'{input,assignment,revision}' = x.revision::text
    AND body#>>'{input,assignment,computerId}' = x.computer_id::text
    AND body#>>'{input,assignment,connectionId}' = x.connection_id::text
    AND body#>>'{input,assignment,sessionId}' = x.session_id::text
    AND body#>>'{input,assignment,runId}' = h.id AND body#>>'{input,assignment,stepId}' = s.id
    AND (body#>>'{input,assignment,attemptMs}')::bigint = extract(epoch FROM x.attempt)*1000
    AND extract(epoch FROM b.expires_at)*1000 <= (body#>>'{input,expiresAtMs}')::bigint
    AND (body#>>'{input,expiresAtMs}')::bigint - (body#>>'{input,capturedAtMs}')::bigint BETWEEN 1 AND 60000
    AND (body#>>'{input,capturedAtMs}')::bigint <= extract(epoch FROM signed.decided_at)*1000
    AND NOT EXISTS (SELECT FROM public.run_steps other WHERE other.run_id = h.id AND other.status = 'RUNNING' AND other.id <> s.id)
  FOR SHARE OF b,r,p,c,u,m,d,o,f,i,x,h,s,l,w FOR UPDATE OF a;
  stamp := clock_timestamp();
  IF horizon IS NULL OR horizon <= stamp THEN RETURN NULL; END IF;
  UPDATE public.approvals SET consumed_at = stamp AT TIME ZONE 'UTC'
    WHERE id = target AND tenant_id = tenant AND consumed_at IS NULL
      AND decided_at <= stamp AT TIME ZONE 'UTC' AND expires_at > stamp AT TIME ZONE 'UTC';
  IF FOUND THEN RETURN horizon; END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.consume_computer_click(text,text,text,text,uuid,uuid) FROM PUBLIC;
COMMIT;
