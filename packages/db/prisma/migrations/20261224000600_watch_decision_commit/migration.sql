-- Schema batch 6 (MOB-12 part 2, EK4-05): a Watch decision decides the paired approval. Additive.
-- Before: consume_watch_grant records an immutable Watch decision and nothing applies it.
-- After: commit_watch_decision does both in one transaction, or neither. Only for a Watch key
-- whose enrollment carries the phone key's signature (watch_credentials.phone_signature,
-- checked by the API: packages/api/src/modules/device-pairing/watch-enrollment.ts).
-- EXECUTE (aicos_pairing only): packages/db/scripts/watch-decision-grants.sql.
-- The phone path keeps its bytes: same receipt, same chain, same channel.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- approvals before paired_audit.decisions: the live phone decision takes them in this order.
-- squawk-ignore ban-drop-constraint
ALTER TABLE approvals DROP CONSTRAINT approvals_decided_channel_check,
  ADD CONSTRAINT approvals_decided_channel_check
    CHECK (decided_channel IS NULL OR decided_channel IN ('desktop','cli','phone','watch')) NOT VALID;
-- A constant default: no row is rewritten, every present decision is the phone's.
ALTER TABLE paired_audit.decisions ADD COLUMN channel text NOT NULL DEFAULT 'phone';
ALTER TABLE paired_audit.decisions ADD CONSTRAINT decisions_channel_check
  CHECK (channel IN ('phone','watch')) NOT VALID;

-- Body of 20261220155500; only the decisions branch knows the Watch. A stream of its own, like
-- Stop, so the readers of the phone chain never meet the new protocol there.
CREATE OR REPLACE FUNCTION paired_audit.link_receipt() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  r jsonb := NEW.projection;
  s jsonb := r->'scope';
  stream_ref text;
  prior paired_audit.links%ROWTYPE;
  stamp bigint;
  utc_day bigint;
  seq bigint;
  n bigint;
  base text;
  zero_hash CONSTANT text := repeat('0',64);
  payload text;
BEGIN
  SELECT paired_audit.alias_for(e.tenant_id,e.kind,e.actor_id,NEW.company_id) INTO STRICT stream_ref
    FROM (SELECT tenant_id, actor_id,
            CASE channel WHEN 'watch' THEN 'chain-watch-v1' ELSE 'chain-v1' END AS kind,
            CASE channel WHEN 'watch' THEN 'braavo.watch-decision-audit' ELSE 'braavo.decision-audit' END AS protocol
            FROM paired_audit.decisions WHERE receipt_id=NEW.receipt_id
          UNION ALL
          SELECT tenant_id, actor_id, 'chain-stop-v1', 'braavo.stop-audit'
            FROM paired_audit.stops WHERE receipt_id=NEW.receipt_id AND company_id=NEW.company_id) e
    WHERE e.protocol = r->>'protocol';
  PERFORM pg_advisory_xact_lock(hashtextextended(stream_ref,408));
  SELECT * INTO prior FROM paired_audit.links WHERE stream=stream_ref ORDER BY position DESC LIMIT 1;
  stamp := floor(extract(epoch FROM clock_timestamp())*1000)::bigint;
  IF stamp < prior.recorded_ms THEN RAISE EXCEPTION 'Audit clock reversed'; END IF;
  utc_day := stamp / 86400000;
  seq := coalesce(prior.position,0)+1;
  IF prior.day_number = utc_day THEN
    n := prior.day_count+1;
    base := prior.previous_day;
  ELSE
    n := 1;
    base := coalesce(prior.digest,zero_hash);
  END IF;
  payload := array_to_string(ARRAY['braavo.daily.v1',stream_ref,seq::text,stamp::text,
    utc_day::text,n::text,base,coalesce(prior.digest,zero_hash),
    r->>'protocol',r->>'version',r->>'receiptRef',r->>'actorRef',r->>'deviceRef',
    r->>'sessionRef',r->>'phoneSessionRef',r->>'decision',r->>'decidedAtMs',
    s->>'tenantRef',s->>'runRef',s->>'approvalRef',s->>'actionRef'], '|');
  INSERT INTO paired_audit.links VALUES (stream_ref,seq,NEW.receipt_id,stamp,utc_day,n,base,
    encode(sha256(convert_to(payload,'UTF8')),'hex'));
  RETURN NEW;
END;
$$;

-- Body of 20261219123500; only the protocol name depends on the channel. It is part of the
-- hashed payload of link_receipt, so the chain itself tells the two kinds apart.
CREATE OR REPLACE FUNCTION paired_audit.project() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  t text := NEW.tenant_id;
  company text;
BEGIN
  SELECT company_id INTO STRICT company FROM public.paired_approvals
    WHERE approval_id=NEW.approval_id AND tenant_id=t AND recipient_user_id=NEW.actor_id AND run_id=NEW.run_id;
  INSERT INTO paired_audit.receipts VALUES (NEW.receipt_id, company, jsonb_build_object(
    'protocol',CASE NEW.channel WHEN 'watch' THEN 'braavo.watch-decision-audit' ELSE 'braavo.decision-audit' END,'version',1,
    'receiptRef',replace(NEW.receipt_id::text,'-',''),
    'actorRef',paired_audit.alias_for(t,'actor',NEW.actor_id),
    'deviceRef',paired_audit.alias_for(t,'device',NEW.device_id,NEW.key_id,NEW.public_key),
    'sessionRef',paired_audit.alias_for(t,'session',NEW.owner_session_id),
    'phoneSessionRef',paired_audit.alias_for(t,'session',NEW.phone_session_id),
    'decision',NEW.decision,'decidedAtMs',(extract(epoch FROM NEW.decided_at)*1000)::bigint,
    'scope',jsonb_build_object(
      'tenantRef',paired_audit.alias_for(t,'tenant',t),
      'runRef',paired_audit.alias_for(t,'run',NEW.run_id),
      'approvalRef',paired_audit.alias_for(t,'approval',NEW.approval_id),
      'actionRef',paired_audit.alias_for(t,'action',NEW.run_id,NEW.relay_session_id,
        NEW.local_task_id,NEW.local_action_id,NEW.action_hash))));
  RETURN NEW;
END;
$$;

-- Body of 20261222100000; the channel condition is wider, and a person who decided can be deleted.
CREATE OR REPLACE FUNCTION guard_paired_decision() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF left(OLD.id,4) = 'p16_' OR left(NEW.id,4) = 'p16_' THEN
    IF session_user = 'aicos_pairing' AND current_user <> session_user
       AND OLD.status = 'PENDING' AND NEW.status IN ('APPROVED','REJECTED')
       AND NEW.decided_by IS NOT NULL AND NEW.decided_at IS NOT NULL AND NEW.decided_at < OLD.expires_at
       AND NEW.consumed_at IS NULL
       -- A signed decision always carries its channel: the phone's, or the Watch's with its
       -- recorded decision, which only consume_watch_grant can write.
       AND OLD.decided_channel IS NULL AND NEW.decided_client_id IS NOT NULL
       AND (NEW.decided_channel = 'phone' OR (NEW.decided_channel = 'watch' AND EXISTS (
         SELECT FROM public.watch_decisions x WHERE x.approval_id = OLD.id AND x.tenant_id = OLD.tenant_id
           AND x.action_hash = OLD.action_hash AND x.decision = NEW.status::text
           AND x.decided_at AT TIME ZONE 'UTC' = NEW.decided_at)))
       AND (to_jsonb(OLD) - ARRAY['status','decided_by','decided_at','decided_channel','decided_client_id'])
       = (to_jsonb(NEW) - ARRAY['status','decided_by','decided_at','decided_channel','decided_client_id']) THEN RETURN NEW; END IF;
    -- Only the isolated definer may stamp consumption. No changes to the decision.
    IF session_user = 'aicos_pairing' AND current_user <> session_user
       AND OLD.status = 'APPROVED' AND OLD.consumed_at IS NULL
       AND OLD.decided_at <= NEW.consumed_at AND NEW.consumed_at < OLD.expires_at
       AND (to_jsonb(OLD) - 'consumed_at') = (to_jsonb(NEW) - 'consumed_at') THEN RETURN NEW; END IF;
    -- The foreign key forgets a deleted person (ON DELETE SET NULL). The decision itself stays.
    IF OLD.decided_by IS NOT NULL AND NEW.decided_by IS NULL AND pg_trigger_depth() > 1
       AND (to_jsonb(OLD) - 'decided_by') = (to_jsonb(NEW) - 'decided_by')
       AND NOT EXISTS (SELECT FROM public.users u WHERE u.id = OLD.decided_by) THEN RETURN NEW; END IF;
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

-- Who signed the audited decision: this phone key itself, or a live Watch key that this phone
-- key enrolled with its signature, through the same phone session, for this very decision.
CREATE FUNCTION paired_audit.signer_matches(signed paired_audit.decisions, phone text, phone_device text, phone_key text)
RETURNS boolean LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT coalesce(CASE signed.channel
    WHEN 'phone' THEN signed.public_key = phone AND signed.device_id = phone_device AND signed.key_id = phone_key
    WHEN 'watch' THEN EXISTS (SELECT FROM public.watch_decisions x
      JOIN public.watch_decision_grants g ON g.grant_id = x.grant_id AND g.tenant_id = x.tenant_id
      JOIN public.watch_credentials w ON w.public_key = g.watch_public_key AND w.tenant_id = x.tenant_id
      WHERE x.approval_id = signed.approval_id AND x.tenant_id = signed.tenant_id AND x.decision = signed.decision
        AND x.action_hash = signed.action_hash AND x.decided_at = signed.decided_at
        AND w.public_key = signed.public_key AND w.device_id = signed.device_id AND w.key_id = signed.key_id
        AND w.user_id = signed.actor_id AND w.phone_public_key = phone AND w.phone_session = signed.phone_session_id
        AND w.phone_signature IS NOT NULL AND w.revoked_at IS NULL AND w.valid_until > clock_timestamp())
    END, false);
$$;
REVOKE ALL ON FUNCTION paired_audit.signer_matches(paired_audit.decisions,text,text,text) FROM PUBLIC;

-- Body of 20261221000700; only the signer check moved into signer_matches. consume_computer_click
-- stays as it is: it takes the phone's own signature only, because a click is read as a picture.
CREATE OR REPLACE FUNCTION public.consume_execution_grant(tenant text, actor text, target text,
  review text, computer uuid, connection_ref uuid) RETURNS timestamptz
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog SET join_collapse_limit = 1 SET jit = off AS $$
DECLARE
  stamp timestamptz(3);
  horizon timestamptz;
  effect uuid;
  body jsonb;
BEGIN
  IF session_user <> 'aicos_pairing' OR public.current_tenant_id() IS DISTINCT FROM tenant
    OR octet_length(review) > 65536 THEN RETURN NULL; END IF;
  body := review::jsonb;
  PERFORM 1 FROM public.paired_approvals WHERE approval_id = target AND tenant_id = tenant
    AND recipient_user_id = actor AND revoked_at IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- A Watch key that signed is locked first, so a revocation is either seen below or waits for this.
  PERFORM 1 FROM paired_audit.decisions signed
    JOIN public.watch_credentials k ON k.public_key = signed.public_key AND k.tenant_id = signed.tenant_id
    WHERE signed.approval_id = target AND signed.tenant_id = tenant AND signed.channel = 'watch' FOR SHARE OF k;

  SELECT least(b.expires_at,o.expires_at,f.expires_at,x.expires_at,
    r.deadline AT TIME ZONE 'UTC',h.deadline AT TIME ZONE 'UTC'), e.id INTO horizon, effect
  FROM public.paired_approvals b
  JOIN public.approvals a ON a.id = b.approval_id AND a.run_id = b.run_id AND a.tenant_id = tenant
  JOIN paired_audit.decisions signed ON signed.approval_id = a.id AND signed.tenant_id = tenant
    AND signed.actor_id = actor AND signed.decision = 'APPROVED' AND signed.nonce = a.nonce
    AND signed.decided_at = a.decided_at AT TIME ZONE 'UTC' AND signed.expires_at = b.expires_at
    AND signed.action_hash = b.action_hash AND signed.run_id = b.run_id
    AND signed.owner_session_id = b.owner_session_id AND signed.phone_session_id = b.phone_session_id
    AND signed.relay_session_id = b.relay_session_id
    AND signed.local_action_id = b.local_action_id AND signed.local_task_id = b.local_task_id
  JOIN public.runs r ON r.id = b.run_id AND r.tenant_id = tenant AND r.owner_user_id = actor AND r.workspace_id = b.company_id
  JOIN public.pipelines p ON p.id = b.pipeline_id AND p.id = r.pipeline_id AND p.company_id = b.company_id
  JOIN public.companies c ON c.id = b.company_id AND c.tenant_id = tenant AND c.status = 'ACTIVE'
  JOIN public.users u ON u.id = actor AND u.tenant_id = tenant AND u.email_verified_at IS NOT NULL
  JOIN public.company_members m ON m.user_id = actor AND m.company_id = c.id AND m.tenant_id = tenant
  JOIN public.device_credentials d ON d.public_key = b.public_key AND d.tenant_id = tenant AND d.user_id = actor
    AND paired_audit.signer_matches(signed, d.public_key, d.device_id, d.key_id)
  JOIN public.pairing_sessions o ON o.id = b.owner_session_id AND o.id = d.session_id AND o.tenant_id = tenant AND o.user_id = actor
  JOIN public.pairing_sessions f ON f.id = b.phone_session_id AND f.id = d.phone_session AND f.tenant_id = tenant AND f.user_id = actor
  JOIN public.pairing_intents i ON i.id = d.delegation_id AND i.public_key = d.public_key AND i.decision = 'APPROVE'
  JOIN public.execution_assignments x ON x.id::text = b.local_task_id AND x.tenant_id = tenant AND x.user_id = actor
    AND x.computer_id = computer AND x.connection_id = connection_ref AND x.sequence > 0 AND NOT x.ended
  JOIN public.execution_effects e ON e.assignment_id = x.id AND e.tenant_id = tenant AND e.settled_at IS NULL
  JOIN public.runs h ON h.id = x.run_id AND h.tenant_id = tenant AND h.owner_user_id = actor AND h.workspace_id = c.id
    AND h.pipeline_id = p.id AND h.status = 'RUNNING' AND (h.state IS NULL OR h.state = 'RUNNING') AND h.completed_at IS NULL
  JOIN public.run_steps s ON s.id = x.step_id AND s.run_id = h.id AND s.started_at AT TIME ZONE 'UTC' = x.attempt
    AND s.status = 'RUNNING' AND s.completed_at IS NULL
  JOIN public.work_session_runs l ON l.run_id = h.id AND l.tenant_id = tenant AND l.session_id = x.session_id
  JOIN public.work_sessions w ON w.id = l.session_id AND w.owner_id = actor AND w.tenant_id = tenant
    AND w.company_id = c.id AND w.revision = x.revision AND NOT w.closed
  WHERE b.approval_id = target AND b.tenant_id = tenant AND b.recipient_user_id = actor
    AND b.surface IN ('desktop','cli') AND b.claimed_at IS NOT NULL AND b.revoked_at IS NULL
    AND u.role IN ('ADMIN','OWNER') AND m.role IN ('MEMBER','OWNER') AND d.revoked_at IS NULL
    AND d.enrolled_at <= signed.decided_at AND i.claimed_at <= signed.decided_at
    AND o.revoked_at IS NULL AND f.revoked_at IS NULL AND o.side = 'owner' AND f.side = 'phone'
    AND o.authenticated_at <= signed.decided_at AND f.authenticated_at <= signed.decided_at
    AND r.status = 'WAITING_APPROVAL' AND r.state = 'NEEDS_APPROVAL' AND r.completed_at IS NULL
    AND left(r.id,5) <> 'pr16_' AND left(h.id,5) <> 'pr16_' AND r.id <> h.id
    AND x.expires_at > clock_timestamp()
    AND a.status = 'APPROVED' AND a.consumed_at IS NULL AND a.decided_by = actor
    AND a.expires_at AT TIME ZONE 'UTC' = b.expires_at AND a.action_hash = b.action_hash
    AND b.review_json = review AND body->>'toolName' = 'run.executor.effect.v1' AND body->>'type' = 'SPEND'
    AND body->>'tenantId' = tenant AND body->>'runId' = r.id AND body->'amountUsd' = 'null'::jsonb
    AND body#>>'{input,op}' = 'execute' AND body#>>'{input,localTaskId}' = b.local_task_id
    AND body#>>'{input,localTaskId}' = x.id::text
    AND body#>>'{input,relaySessionId}' = b.relay_session_id AND body#>>'{input,localActionId}' = b.local_action_id
    AND body#>>'{input,effect,effectId}' = e.id::text
    AND body#>>'{input,effect,effectHash}' = e.effect_hash
    AND body#>>'{input,effect,assignmentId}' = x.id::text
    AND body#>>'{input,effect,computerId}' = x.computer_id::text
    AND body#>>'{input,effect,runId}' = h.id AND body#>>'{input,effect,stepId}' = s.id
    AND (body#>>'{input,effect,attemptMs}')::bigint = extract(epoch FROM x.attempt)*1000
    AND body#>>'{input,effect,sessionId}' = x.session_id::text
    AND NOT EXISTS (SELECT FROM public.run_steps other WHERE other.run_id = h.id AND other.status = 'RUNNING' AND other.id <> s.id)
  FOR SHARE OF b,r,p,c,u,m,d,o,f,i,e,h,s,l,w FOR UPDATE OF a,x;
  stamp := clock_timestamp();
  IF horizon IS NULL OR effect IS NULL OR horizon <= stamp THEN RETURN NULL; END IF;
  -- The key is the effect: a second grant for the same effect finds the row
  -- (or waits for the first transaction and then finds it) and consumes nothing.
  INSERT INTO public.execution_grant_consumptions (effect_id, tenant_id, approval_id, consumed_at)
    VALUES (effect, tenant, target, stamp) ON CONFLICT DO NOTHING;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE public.approvals SET consumed_at = stamp AT TIME ZONE 'UTC'
    WHERE id = target AND tenant_id = tenant AND consumed_at IS NULL
      AND decided_at <= stamp AT TIME ZONE 'UTC' AND expires_at > stamp AT TIME ZONE 'UTC';
  IF NOT FOUND THEN RAISE EXCEPTION 'Execution grant unavailable'; END IF;
  RETURN horizon;
END;
$$;
REVOKE ALL ON FUNCTION public.consume_execution_grant(text,text,text,text,uuid,uuid) FROM PUBLIC;

-- Spend the Watch grant, record the Watch decision and decide the approval, together.
-- The API verifies the Watch's signature first. A refusal is NULL or an error and changes nothing.
CREATE FUNCTION public.commit_watch_decision(grant_ref text, tenant text, watch_key text, verdict text, sig text)
RETURNS text LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  target text;
  person text;
  device text;
  wkey text;
  receipt text;
  stamp timestamptz(3);
BEGIN
  IF session_user <> 'aicos_pairing' OR tenant IS NULL
     OR public.current_tenant_id() IS DISTINCT FROM tenant THEN RETURN NULL; END IF;
  SELECT g.approval_id, w.user_id, w.device_id, w.key_id INTO target, person, device, wkey
    FROM public.watch_decision_grants g
    JOIN public.watch_credentials w ON w.public_key = g.watch_public_key AND w.tenant_id = g.tenant_id
    WHERE g.grant_id = grant_ref AND g.tenant_id = tenant AND g.watch_public_key = watch_key
      AND w.phone_signature IS NOT NULL;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- The phone decides first in this order as well; the locks below come in another one.
  PERFORM 1 FROM public.paired_approvals b WHERE b.approval_id = target AND b.tenant_id = tenant FOR UPDATE;
  -- What stays with the phone, whatever the API allows. External control and a site permission are
  -- applied from the phone's signature only, so a Watch may not even refuse them. A click is read as
  -- a picture and a grant with a review as text: a Watch shows neither, so it may only refuse.
  IF EXISTS (SELECT FROM public.paired_approvals b
      WHERE b.approval_id = target AND b.tenant_id = tenant
        AND (b.review_json IS NULL OR (b.review_json::jsonb)->>'toolName' IS NULL
          OR (b.review_json::jsonb)->>'toolName' IN ('external_control.n8n.v1','site.permission.v1')
          OR verdict IS DISTINCT FROM 'REJECTED' AND ((b.review_json::jsonb)->>'toolName' = 'computer.click.v1'
            OR coalesce((b.review_json::jsonb)->'input' ? 'review', false)))) THEN
    RETURN NULL;
  END IF;
  -- Same authority as the phone.
  IF NOT public.lock_paired_grant(target, tenant, person) THEN RETURN NULL; END IF;
  -- Checks grant, Watch key, phone key and session again, spends the grant, writes the decision.
  receipt := public.consume_watch_grant(grant_ref, tenant, watch_key, verdict, sig);
  IF receipt IS NULL THEN RETURN NULL; END IF;
  SELECT x.decided_at INTO STRICT stamp FROM public.watch_decisions x WHERE x.receipt_id = receipt;

  UPDATE public.approvals a SET status = verdict::public."ApprovalStatus",
    decided_by = person, decided_at = stamp AT TIME ZONE 'UTC',
    decided_channel = 'watch', decided_client_id = device
  FROM public.paired_approvals b
    JOIN public.pairing_sessions o ON o.id = b.owner_session_id
    JOIN public.pairing_sessions f ON f.id = b.phone_session_id
  WHERE a.id = target AND b.approval_id = a.id AND b.tenant_id = tenant AND b.recipient_user_id = person
    AND o.authenticated_at <= stamp AND f.authenticated_at <= stamp AND least(o.expires_at, f.expires_at) > stamp
    AND b.review_json IS NOT NULL AND b.claimed_at <= stamp AND b.revoked_at IS NULL
    AND b.expires_at = a.expires_at AT TIME ZONE 'UTC' AND b.expires_at > stamp
    AND a.status = 'PENDING' AND a.consumed_at IS NULL;
  -- Raise, not return: the spent grant and the recorded decision must roll back together.
  IF NOT FOUND THEN RAISE EXCEPTION 'Watch decision unavailable'; END IF;

  INSERT INTO paired_audit.decisions (approval_id, tenant_id, actor_id, owner_session_id, phone_session_id,
    device_id, key_id, public_key, run_id, relay_session_id, local_task_id, local_action_id, action_hash,
    nonce, expires_at, decision, decided_at, channel)
  SELECT b.approval_id, b.tenant_id, b.recipient_user_id, b.owner_session_id, b.phone_session_id,
    device, wkey, watch_key, b.run_id, b.relay_session_id, b.local_task_id, b.local_action_id, b.action_hash,
    a.nonce, b.expires_at, verdict, stamp, 'watch'
  FROM public.paired_approvals b JOIN public.approvals a ON a.id = b.approval_id
  WHERE b.approval_id = target AND b.tenant_id = tenant;
  IF NOT FOUND THEN RAISE EXCEPTION 'Missing paired audit'; END IF;
  RETURN receipt;
END;
$$;
REVOKE ALL ON FUNCTION public.commit_watch_decision(text,text,text,text,text) FROM PUBLIC;
COMMIT;
