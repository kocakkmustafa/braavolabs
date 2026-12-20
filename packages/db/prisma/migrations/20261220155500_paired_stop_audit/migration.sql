-- BRA-408 AJS-08 trusted Stop authority. Additive only. No schema.prisma change
-- (paired_audit is not modelled in Prisma).
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;

-- One immutable row per device-signed Stop. Never cancels or retires a run:
-- the legacy relay kill stays the effect; this is the trusted record of who
-- asked, bound to the paired run, relay session and both live sessions.
CREATE TABLE paired_audit.stops (
  receipt_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id text NOT NULL,
  company_id text NOT NULL,
  actor_id text NOT NULL,
  owner_session_id text NOT NULL,
  phone_session_id text NOT NULL CHECK (phone_session_id <> owner_session_id),
  device_id text NOT NULL,
  key_id text NOT NULL,
  public_key text NOT NULL,
  run_id text NOT NULL,
  relay_session_id text NOT NULL,
  nonce text NOT NULL CHECK (nonce ~ '^[A-Za-z0-9_-]{32}$'),
  expires_at timestamptz(3) NOT NULL,
  stopped_at timestamptz(3) NOT NULL CHECK (stopped_at < expires_at),
  -- One Stop per run on a relay session (a host session may carry several runs).
  UNIQUE (tenant_id, run_id, relay_session_id),
  UNIQUE (tenant_id, nonce)
);
REVOKE ALL ON paired_audit.stops FROM PUBLIC;
CREATE TRIGGER immutable BEFORE UPDATE OR DELETE OR TRUNCATE ON paired_audit.stops
  FOR EACH STATEMENT EXECUTE FUNCTION paired_audit.immutable();

-- Same field set as braavo.decision-audit so braavo.daily.v1 hashes it
-- unchanged. approvalRef = alias of the Stop event, actionRef = (run, relay).
CREATE FUNCTION paired_audit.project_stop() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
DECLARE
  t text := NEW.tenant_id;
BEGIN
  INSERT INTO paired_audit.receipts VALUES (NEW.receipt_id, NEW.company_id, jsonb_build_object(
    'protocol','braavo.stop-audit','version',1,
    'receiptRef',replace(NEW.receipt_id::text,'-',''),
    'actorRef',paired_audit.alias_for(t,'actor',NEW.actor_id),
    'deviceRef',paired_audit.alias_for(t,'device',NEW.device_id,NEW.key_id,NEW.public_key),
    'sessionRef',paired_audit.alias_for(t,'session',NEW.owner_session_id),
    'phoneSessionRef',paired_audit.alias_for(t,'session',NEW.phone_session_id),
    'decision','STOPPED','decidedAtMs',(extract(epoch FROM NEW.stopped_at)*1000)::bigint,
    'scope',jsonb_build_object(
      'tenantRef',paired_audit.alias_for(t,'tenant',t),
      'runRef',paired_audit.alias_for(t,'run',NEW.run_id),
      'approvalRef',paired_audit.alias_for(t,'stop',NEW.receipt_id::text),
      'actionRef',paired_audit.alias_for(t,'stop-target',NEW.run_id,NEW.relay_session_id))));
  RETURN NEW;
END;
$$;
CREATE TRIGGER project_stop AFTER INSERT ON paired_audit.stops
  FOR EACH ROW EXECUTE FUNCTION paired_audit.project_stop();

-- Decisions keep stream alias 'chain-v1' byte for byte, so existing decision
-- streams, read_paired_link and the GOZ-09 contiguous CSV export are unchanged.
-- Stops chain in the same immutable links table and braavo.daily.v1 digest, in
-- a separate per (tenant, actor, company) stream 'chain-stop-v1'. Exactly one
-- source row must match; anything else fails the insert.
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
    FROM (SELECT tenant_id, actor_id, 'chain-v1' AS kind, 'braavo.decision-audit' AS protocol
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

-- Caller: the isolated pairing executor (aicos_pairing) after it verified the
-- ES256 braavo.signed-stop envelope against the enrolled key. Every bound
-- field is rechecked here under lock from server rows, never trusted input.
-- The run must own the relay session through a server-created, claimed paired
-- delivery queued to this exact device and key, from an approved, claimed
-- delegation, still unrevoked: any invalidation (owner, pipeline, company,
-- membership or role change, observed host end) is permanent, as for decisions,
-- even if the change is reverted later. The run need not still be open: the
-- legacy kill never waits for this record and may end the run first. A Stop is
-- recorded at most 120 s after the run completed and within its 120 s signed
-- expiry; the record is unavailable after that, the legacy kill is not.
-- Record only, no run state change. Single use per (run, relay)
-- and per tenant nonce. Returns the receipt id or NULL.
CREATE FUNCTION public.commit_signed_paired_stop(tenant text, recipient text, origin text, phone text,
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
      AND b.claimed_at IS NOT NULL AND b.claimed_at <= stamp AND b.revoked_at IS NULL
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

-- Same single-event authority as read_paired_link, keyed by the Stop receipt.
CREATE FUNCTION public.read_paired_stop_link(tenant text, receipt uuid, actor text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('stream',l.stream,'position',l.position,'recordedMs',l.recorded_ms,
    'day',l.day_number,'count',l.day_count,'previousDay',l.previous_day,'digest',l.digest,
    'receipt',r.projection,'head',jsonb_build_object('stream',h.stream,'position',h.position,'digest',h.digest))
  FROM paired_audit.stops s JOIN paired_audit.receipts r USING (receipt_id)
    JOIN paired_audit.links l USING (receipt_id)
    JOIN public.users u ON u.tenant_id = s.tenant_id AND u.id = s.actor_id
    JOIN public.companies c ON c.tenant_id = s.tenant_id AND c.id = s.company_id
    JOIN public.company_members m ON m.tenant_id = s.tenant_id AND m.company_id = c.id AND m.user_id = u.id
    CROSS JOIN LATERAL (SELECT * FROM paired_audit.links WHERE stream = l.stream ORDER BY position DESC LIMIT 1) h
  WHERE tenant = current_setting('app.tenant_id', true) AND s.tenant_id = tenant
    AND s.receipt_id = receipt AND s.actor_id = actor AND c.status = 'ACTIVE'
    AND u.email_verified_at IS NOT NULL AND u.role IN ('ADMIN','OWNER')
$$;
REVOKE ALL ON FUNCTION public.read_paired_stop_link(text,uuid,text) FROM PUBLIC;
COMMIT;
