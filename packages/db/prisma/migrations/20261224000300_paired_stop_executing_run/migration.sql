-- Schema batch 6 (AJS-08). One definer replaced, same signature and grants. No table change.
-- A signed Stop may also name the executing run of an execution grant. Every
-- other check stays: both sessions, key, role, company, the 120 s rules, one
-- Stop per (run, relay session) and per nonce.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Body of 20261222100200; only the run join and the run condition differ.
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
    JOIN public.runs r ON r.id = target_run AND r.tenant_id = b.tenant_id AND r.owner_user_id = recipient AND r.workspace_id = b.company_id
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
    WHERE b.tenant_id = tenant AND b.recipient_user_id = recipient
      -- The delivery's own run, or the executing run of an execution grant. That
      -- run stands in the review the phone was shown (immutable, under the action
      -- hash) and must still be the run of the assignment the grant is for. A review that is no
      -- jsonb (an escaped NUL, half a surrogate pair) names no run and must not break the Stop.
      AND (b.run_id = target_run OR CASE WHEN left(b.review_json, 1) = '{' AND pg_input_is_valid(b.review_json, 'jsonb') THEN
        b.review_json::jsonb->>'toolName' = 'run.executor.effect.v1'
        AND b.review_json::jsonb->>'tenantId' = tenant AND b.review_json::jsonb->>'runId' = b.run_id
        AND b.review_json::jsonb#>>'{input,op}' = 'execute'
        AND b.review_json::jsonb#>>'{input,relaySessionId}' = b.relay_session_id
        AND b.review_json::jsonb#>>'{input,localActionId}' = b.local_action_id
        AND b.review_json::jsonb#>>'{input,effect,assignmentId}' = b.local_task_id
        AND b.review_json::jsonb#>>'{input,effect,runId}' = target_run
        AND EXISTS (SELECT FROM public.execution_assignments x WHERE x.id::text = b.local_task_id
          AND x.tenant_id = tenant AND x.user_id = recipient AND x.run_id = target_run)
      ELSE false END)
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
