-- Schema batch 4 (OTO-02). Additive only: one new definer, nothing else changes.
-- Copies a device-signed phone verdict onto the agent's own n8n PAUSE/RESUME
-- approval, once, and only when every signed field equals the stored request.
-- The phone signs an ordinary p16_ SPEND grant whose tool is
-- external_control.n8n.v1 and whose input names the control and repeats its pin.
-- Returns APPROVED, REJECTED or NULL (every refusal). It decides only: the
-- control's consumed_at stays NULL and claimN8nPermit spends it once after
-- re-reading the ENT-10 authority. RETRY and STOP are not carried.
-- EXECUTE (aicos_pairing only): packages/db/scripts/paired-delivery-grants.sql.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE FUNCTION public.apply_external_control_decision(tenant text, actor text, target text, review text)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET join_collapse_limit = 1 SET jit = off AS $$
DECLARE
  stamp timestamptz(3);
  horizon timestamptz;
  verdict text;
  control text;
  body jsonb;
BEGIN
  IF session_user <> 'aicos_pairing' OR tenant IS NULL OR public.current_tenant_id() IS DISTINCT FROM tenant
    OR review IS NULL OR octet_length(review) > 65536 THEN RETURN NULL; END IF;
  PERFORM 1 FROM public.paired_approvals WHERE approval_id = target AND tenant_id = tenant
    AND recipient_user_id = actor AND review_json = review AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Parsed only after it equals the stored, hash-checked review: never raises on input.
  body := review::jsonb;
  -- The control approval before its run: /stop and the decide route lock in that
  -- order (run/router.ts), so a verdict and a Stop at the same moment cannot deadlock.
  PERFORM 1 FROM public.approvals WHERE id = body#>>'{input,approvalId}' AND tenant_id = tenant FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;

  SELECT least(b.expires_at,o.expires_at,f.expires_at,e.expires_at AT TIME ZONE 'UTC',
    r.deadline AT TIME ZONE 'UTC',h.deadline AT TIME ZONE 'UTC'), signed.decision, e.id
    INTO horizon, verdict, control
  FROM public.paired_approvals b
  JOIN public.approvals a ON a.id = b.approval_id AND a.run_id = b.run_id AND a.tenant_id = tenant
  JOIN paired_audit.decisions signed ON signed.approval_id = a.id AND signed.tenant_id = tenant
    AND signed.actor_id = actor AND signed.decision = a.status::text AND signed.nonce = a.nonce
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
  -- The agent's own control request, still open, on a run of the same company.
  JOIN public.approvals e ON e.id = body#>>'{input,approvalId}' AND e.tenant_id = tenant AND e.type = 'EXTERNAL_CONTROL'
  JOIN public.runs h ON h.id = e.run_id AND h.tenant_id = tenant AND h.owner_user_id = actor AND h.workspace_id = c.id
    AND h.trigger = 'manual' AND h.status = 'WAITING_APPROVAL' AND (h.state IS NULL OR h.state = 'NEEDS_APPROVAL')
    AND h.completed_at IS NULL
  JOIN public.pipelines q ON q.id = h.pipeline_id AND q.company_id = c.id
  WHERE b.approval_id = target AND b.tenant_id = tenant AND b.recipient_user_id = actor
    AND b.surface IN ('desktop','cli') AND b.claimed_at IS NOT NULL AND b.revoked_at IS NULL
    AND u.role IN ('ADMIN','OWNER') AND m.role IN ('MEMBER','OWNER') AND d.revoked_at IS NULL
    AND d.enrolled_at <= signed.decided_at AND i.claimed_at <= signed.decided_at
    AND o.revoked_at IS NULL AND f.revoked_at IS NULL AND o.side = 'owner' AND f.side = 'phone'
    AND o.authenticated_at <= signed.decided_at AND f.authenticated_at <= signed.decided_at
    AND r.status = 'WAITING_APPROVAL' AND r.state = 'NEEDS_APPROVAL' AND r.completed_at IS NULL
    AND left(r.id,5) <> 'pr16_' AND left(h.id,5) <> 'pr16_'
    AND a.status IN ('APPROVED','REJECTED') AND a.consumed_at IS NULL AND a.decided_by = actor
    AND a.expires_at AT TIME ZONE 'UTC' = b.expires_at AND a.action_hash = b.action_hash
    AND left(e.id,4) <> 'p16_' AND e.status = 'PENDING' AND e.consumed_at IS NULL
    AND e.decided_at IS NULL AND e.decided_by IS NULL AND e.expires_at IS NOT NULL
    AND b.review_json = review AND body->>'toolName' = 'external_control.n8n.v1' AND body->>'type' = 'SPEND'
    AND body->>'tenantId' = tenant AND body->>'runId' = r.id AND body->'amountUsd' = 'null'::jsonb
    AND body#>>'{input,localTaskId}' = b.local_task_id
    AND body#>>'{input,relaySessionId}' = b.relay_session_id AND body#>>'{input,localActionId}' = b.local_action_id
    -- Every signed field equals the stored request, including the ENT-10 pin.
    AND body#>>'{input,runId}' = h.id
    AND body#>>'{input,action}' IN ('PAUSE','RESUME')
    AND body#>>'{input,action}' = e.metadata->>'action'
    AND body#>>'{input,connectionId}' = e.metadata->>'connectionId'
    AND body#>>'{input,targetId}' = e.metadata->>'targetId'
    AND body#>>'{input,binding}' = e.metadata->>'binding'
    AND e.metadata#>>'{n8n,userId}' = actor
    AND body#>>'{input,runStepId}' = e.metadata#>>'{n8n,runStepId}'
    AND body#>>'{input,revision}' = e.metadata#>>'{n8n,revision}'
    AND body#>>'{input,revision}' ~ '^[a-f0-9]{64}$'
  FOR SHARE OF b,r,p,c,u,m,d,o,f,i,h,q FOR UPDATE OF a,e;
  stamp := clock_timestamp();
  IF control IS NULL OR horizon IS NULL OR horizon <= stamp THEN RETURN NULL; END IF;

  -- Decide only. consumed_at of the control stays NULL: the single-use n8n
  -- permit (claimN8nPermit) consumes it after re-reading the run authority.
  UPDATE public.approvals SET status = verdict::public."ApprovalStatus",
    decided_by = actor, decided_at = stamp AT TIME ZONE 'UTC'
    WHERE id = control AND tenant_id = tenant AND status = 'PENDING' AND consumed_at IS NULL
      AND expires_at > stamp AT TIME ZONE 'UTC';
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- A rejected phone grant is terminal by itself (guard_paired_decision never
  -- lets it be consumed); an approved one is spent here, once.
  IF verdict = 'APPROVED' THEN
    UPDATE public.approvals SET consumed_at = stamp AT TIME ZONE 'UTC'
      WHERE id = target AND tenant_id = tenant AND status = 'APPROVED' AND consumed_at IS NULL
        AND decided_at <= stamp AT TIME ZONE 'UTC' AND expires_at > stamp AT TIME ZONE 'UTC';
    IF NOT FOUND THEN RAISE EXCEPTION 'Control grant unavailable'; END IF;
  END IF;
  RETURN verdict;
END;
$$;
REVOKE ALL ON FUNCTION public.apply_external_control_decision(text,text,text,text) FROM PUBLIC;
COMMIT;
