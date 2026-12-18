SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- NULL legacy rows have no review and cannot be decided. Never reconstruct
-- a review from a description. claim_paired_delivery freezes all other fields.
ALTER TABLE paired_approvals ADD COLUMN review_json text;
CREATE FUNCTION capture_paired_review() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  NEW.review_json := nullif(current_setting('app.paired_review', true),'');
  SET LOCAL app.paired_review = '';
  IF NEW.review_json IS NULL OR octet_length(NEW.review_json) > 65536 OR
    'v1:' || encode(sha256(convert_to(NEW.review_json,'UTF8')), 'hex') IS DISTINCT FROM NEW.action_hash
    THEN RAISE EXCEPTION 'Invalid paired review'; END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION capture_paired_review() FROM PUBLIC;
CREATE TRIGGER capture_paired_review BEFORE INSERT ON paired_approvals
  FOR EACH ROW EXECUTE FUNCTION capture_paired_review();

-- The isolated executor verifies ES256 against the locked key. It has no
-- UPDATE on approvals. Only this transition can record its verified result.
CREATE FUNCTION commit_paired_decision(target text, tenant text, recipient text, phone text,
  credential text, action_id text, revision text, challenge text, deadline_ms bigint, choice text)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF choice IS NULL OR choice NOT IN ('APPROVED','REJECTED')
    OR NOT public.lock_paired_grant(target,tenant,recipient) THEN RETURN false; END IF;
  UPDATE public.approvals a SET status = choice::public."ApprovalStatus",
    decided_by = recipient, decided_at = clock_timestamp() AT TIME ZONE 'UTC'
  FROM public.paired_approvals b
  WHERE a.id = target AND b.approval_id = a.id AND b.phone_session_id = phone
    AND b.public_key = credential AND b.local_action_id = action_id AND b.action_hash = revision
    AND b.review_json IS NOT NULL AND b.claimed_at IS NOT NULL AND b.revoked_at IS NULL
    AND b.expires_at = a.expires_at AT TIME ZONE 'UTC'
    AND extract(epoch FROM b.expires_at)*1000 = deadline_ms AND b.expires_at > clock_timestamp()
    AND a.nonce = challenge AND a.status = 'PENDING' AND a.consumed_at IS NULL;
  RETURN FOUND;
END;
$$;
REVOKE ALL ON FUNCTION commit_paired_decision(text,text,text,text,text,text,text,text,bigint,text) FROM PUBLIC;

CREATE OR REPLACE FUNCTION guard_paired_decision() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF left(OLD.id,4) = 'p16_' OR left(NEW.id,4) = 'p16_' THEN
    IF session_user = 'aicos_pairing' AND current_user <> session_user
       AND OLD.status = 'PENDING' AND NEW.status IN ('APPROVED','REJECTED')
       AND NEW.decided_by IS NOT NULL AND NEW.decided_at IS NOT NULL AND NEW.decided_at < OLD.expires_at
       AND NEW.consumed_at IS NULL AND (to_jsonb(OLD) - ARRAY['status','decided_by','decided_at'])
       = (to_jsonb(NEW) - ARRAY['status','decided_by','decided_at']) THEN RETURN NEW; END IF;
    IF NEW.decided_by IS NOT NULL OR NEW.consumed_at IS NOT NULL OR NEW.status <> 'REJECTED'
       OR NEW.decided_at IS NULL OR (to_jsonb(OLD) - ARRAY['status','metadata','decided_at'])
       IS DISTINCT FROM (to_jsonb(NEW) - ARRAY['status','metadata','decided_at']) THEN
      RAISE EXCEPTION 'Paired decision unavailable';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
COMMIT;
