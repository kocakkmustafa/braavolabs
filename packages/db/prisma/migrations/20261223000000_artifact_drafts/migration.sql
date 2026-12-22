-- Schema batch 5 (KOD-07). Additive: one table, two guards, two definers. The two review tables were
-- closed to every role but the owner; they open to the isolated pairing executor only.
-- Rights come from packages/db/scripts/artifact-review-grants.sql, run AFTER an API whose
-- pairing-bootstrap.ts allows them: an older one refuses to start with them.
-- The cleared text is private: never logged, erased when the draft is aborted.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE artifact_drafts (
  id UUID NOT NULL DEFAULT gen_random_uuid(),
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  run_id TEXT NOT NULL,
  -- The owner side's pairing session that published it: selects and guards the draft.
  session_id TEXT NOT NULL,
  -- draft.sessionId of the client: the CLI work session the text comes from. Part of the
  -- signed action hash, so it is kept as sent; it is no authority.
  draft_session_id TEXT NOT NULL CHECK (char_length(draft_session_id) BETWEEN 1 AND 256),
  kind TEXT NOT NULL CHECK (kind IN ('PLAN','SPEC')),
  revision UUID NOT NULL,
  digest TEXT NOT NULL CHECK (digest ~ '^[0-9a-f]{64}$'),
  cleared_text TEXT NULL CHECK (char_length(cleared_text) BETWEEN 1 AND 32768),
  cleared_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  aborted_at TIMESTAMPTZ(3) NULL,
  CONSTRAINT artifact_drafts_pkey PRIMARY KEY (id),
  CONSTRAINT artifact_drafts_revision_key UNIQUE (revision),
  -- An aborted draft keeps its digest, not its text.
  CONSTRAINT artifact_drafts_text CHECK ((aborted_at IS NULL) = (cleared_text IS NOT NULL)),
  CONSTRAINT artifact_drafts_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT artifact_drafts_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE NO ACTION,
  CONSTRAINT artifact_drafts_run_id_fkey FOREIGN KEY (run_id)
    REFERENCES runs(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE UNIQUE INDEX artifact_drafts_live ON artifact_drafts(run_id) WHERE aborted_at IS NULL;
CREATE INDEX artifact_drafts_run_id_idx ON artifact_drafts(run_id);
CREATE INDEX artifact_drafts_user_id_idx ON artifact_drafts(user_id);
CREATE INDEX artifact_drafts_tenant_id_idx ON artifact_drafts(tenant_id);
ALTER TABLE artifact_drafts ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON artifact_drafts USING (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());
-- Were closed to everyone (AND false). Now the pairing role only, as for watch_credentials.
-- It has no right on them until artifact-review-grants.sql runs.
ALTER POLICY tenant_rls ON artifact_reviews USING (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());
ALTER POLICY tenant_rls ON review_subjects USING (current_user = 'aicos_pairing' AND tenant_id = current_tenant_id());

CREATE FUNCTION guard_artifact_draft() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    -- Reads only columns the pairing role may read.
    PERFORM 1 FROM public.runs r
      JOIN public.pairing_sessions o ON o.id = NEW.session_id AND o.tenant_id = r.tenant_id
        AND o.user_id = r.owner_user_id
      WHERE r.id = NEW.run_id AND r.tenant_id = NEW.tenant_id AND r.owner_user_id = NEW.user_id
        AND r.status = 'WAITING_APPROVAL' AND r.completed_at IS NULL
        AND o.side = 'owner' AND o.revoked_at IS NULL AND o.expires_at > clock_timestamp();
    IF NOT FOUND OR NEW.aborted_at IS NOT NULL OR NEW.cleared_text IS NULL OR NEW.cleared_text !~ '[^[:space:]]'
       OR encode(sha256(convert_to(NEW.cleared_text, 'UTF8')), 'hex') <> NEW.digest THEN
      RAISE EXCEPTION 'invalid artifact draft';
    END IF;
    NEW.cleared_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.aborted_at IS NOT NULL OR NEW.aborted_at IS NULL
     OR (to_jsonb(NEW) - ARRAY['aborted_at','cleared_text']) IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['aborted_at','cleared_text']) THEN
    RAISE EXCEPTION 'immutable artifact draft';
  END IF;
  NEW.aborted_at := clock_timestamp();
  NEW.cleared_text := NULL;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_artifact_draft() FROM PUBLIC;
CREATE TRIGGER guard_artifact_draft BEFORE INSERT OR UPDATE ON artifact_drafts
  FOR EACH ROW EXECUTE FUNCTION guard_artifact_draft();

-- A review starts undecided, on a run of its own tenant and person. One error for a foreign and an
-- unknown run, so the answer does not tell whether a run id exists.
CREATE FUNCTION guard_artifact_review_insert() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  PERFORM 1 FROM public.runs r
    WHERE r.id = NEW.run_id AND r.tenant_id = NEW.tenant_id AND r.owner_user_id = NEW.user_id;
  IF NOT FOUND OR NEW.closed_at IS NOT NULL OR NEW.decision IS NOT NULL OR NEW.receipt_ref IS NOT NULL THEN
    RAISE EXCEPTION 'invalid artifact review';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_artifact_review_insert() FROM PUBLIC;
CREATE TRIGGER guard_artifact_review_insert BEFORE INSERT ON artifact_reviews
  FOR EACH ROW EXECUTE FUNCTION guard_artifact_review_insert();

-- The authority query of lib/artifact-review.ts, unchanged in its conditions.
CREATE FUNCTION public.lock_artifact_review(target_run text, tenant text, recipient text,
  origin text, phone text, device text, key_ref text)
RETURNS TABLE (public_key text, stamp timestamptz, until timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
DECLARE
  k text;
  oa timestamptz;
  fa timestamptz;
  oe timestamptz;
  fe timestamptz;
BEGIN
  IF session_user <> 'aicos_pairing' OR tenant IS NULL
     OR public.current_tenant_id() IS DISTINCT FROM tenant OR origin = phone THEN RETURN; END IF;
  SELECT d.public_key, o.authenticated_at, f.authenticated_at, o.expires_at, f.expires_at
    INTO k, oa, fa, oe, fe
    FROM public.runs r
    JOIN public.pipelines p ON p.id = r.pipeline_id
    JOIN public.companies c ON c.id = p.company_id
    JOIN public.users u ON u.id = r.owner_user_id AND u.tenant_id = c.tenant_id
    JOIN public.pairing_sessions o ON o.user_id = u.id AND o.tenant_id = u.tenant_id
    JOIN public.pairing_sessions f ON f.user_id = u.id AND f.tenant_id = u.tenant_id
    JOIN public.device_credentials d ON d.user_id = u.id AND d.tenant_id = u.tenant_id
      AND d.session_id = o.id AND d.phone_session = f.id
    WHERE r.id = target_run AND r.status = 'WAITING_APPROVAL' AND r.tenant_id = tenant
      AND c.tenant_id = tenant AND c.status = 'ACTIVE' AND u.id = recipient
      AND u.role IN ('OWNER','ADMIN') AND u.email_verified_at IS NOT NULL
      AND o.id = origin AND o.side = 'owner' AND o.revoked_at IS NULL
      AND f.id = phone AND f.side = 'phone' AND f.revoked_at IS NULL
      AND d.key_id = key_ref AND d.device_id = device AND d.delegation_id IS NOT NULL
      AND d.enrolled_at IS NOT NULL AND d.revoked_at IS NULL
    FOR UPDATE OF r FOR SHARE OF u, o, f, d, c, p;
  IF NOT FOUND THEN RETURN; END IF;
  stamp := clock_timestamp();      -- after the locks
  IF oa <= stamp AND fa <= stamp AND stamp < oe AND stamp < fe THEN
    public_key := k;
    until := least(oe, fe);
    RETURN NEXT;
  END IF;
END;
$$;
REVOKE ALL ON FUNCTION public.lock_artifact_review(text,text,text,text,text,text,text) FROM PUBLIC;

-- Exactly one "decided" row for this review, without a read right on the log.
CREATE FUNCTION public.artifact_decision_audited(tenant text, actor_ref text, approval_ref text)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog AS $$
  SELECT session_user = 'aicos_pairing' AND public.current_tenant_id() IS NOT DISTINCT FROM tenant
    AND tenant IS NOT NULL
    AND (SELECT count(*) FROM public.activity_log l WHERE l.tenant_id = tenant AND l.actor = actor_ref
      AND l.resource = 'artifact_review' AND l.resource_id = approval_ref
      AND l.action = 'artifact.decided') = 1
$$;
REVOKE ALL ON FUNCTION public.artifact_decision_audited(text,text,text) FROM PUBLIC;
COMMIT;
