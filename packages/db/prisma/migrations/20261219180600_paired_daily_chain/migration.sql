SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;

-- One stream per tenant, actor and company. A row is also a running UTC
-- checkpoint. The last row of each occupied day is its final digest.
CREATE TABLE paired_audit.links (
  stream text NOT NULL,
  position bigint NOT NULL CHECK (position > 0),
  receipt_id uuid NOT NULL UNIQUE REFERENCES paired_audit.receipts(receipt_id),
  recorded_ms bigint NOT NULL,
  day_number bigint NOT NULL,
  day_count bigint NOT NULL,
  previous_day text NOT NULL,
  digest text NOT NULL,
  PRIMARY KEY (stream, position)
);
REVOKE ALL ON paired_audit.links FROM PUBLIC;
CREATE TRIGGER freeze_links BEFORE UPDATE OR DELETE OR TRUNCATE ON paired_audit.links
  FOR EACH STATEMENT EXECUTE FUNCTION paired_audit.immutable();

CREATE FUNCTION paired_audit.link_receipt() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
  SELECT paired_audit.alias_for(d.tenant_id,'chain-v1',d.actor_id,NEW.company_id)
    INTO STRICT stream_ref FROM paired_audit.decisions d WHERE d.receipt_id=NEW.receipt_id;
  -- Serialize until transaction end. The unique key also fails closed
  -- under an older snapshot. Rollbacks consume no positions.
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
  -- Fixed alphabet and order, independent of JSON serialization and timezone.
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
CREATE TRIGGER link_receipt AFTER INSERT ON paired_audit.receipts
  FOR EACH ROW EXECUTE FUNCTION paired_audit.link_receipt();

-- Same single-event authority as #701. A head from a fresh server
-- lookup pins the whole stream without granting enumeration.
CREATE FUNCTION public.read_paired_link(tenant text, target text, actor text)
RETURNS jsonb LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT jsonb_build_object('stream',l.stream,'position',l.position,'recordedMs',l.recorded_ms,
    'day',l.day_number,'count',l.day_count,'previousDay',l.previous_day,'digest',l.digest,
    'receipt',r.projection,'head',jsonb_build_object('stream',h.stream,'position',h.position,'digest',h.digest))
  FROM paired_audit.decisions d JOIN paired_audit.receipts r USING(receipt_id)
    JOIN paired_audit.links l USING(receipt_id)
    CROSS JOIN LATERAL (SELECT * FROM paired_audit.links WHERE stream=l.stream ORDER BY position DESC LIMIT 1) h
  WHERE d.approval_id=target AND d.tenant_id=tenant AND d.actor_id=actor
    AND public.read_paired_receipt(tenant,target,actor)=r.projection
$$;
REVOKE ALL ON FUNCTION public.read_paired_link(text,text,text) FROM PUBLIC;
COMMIT;
