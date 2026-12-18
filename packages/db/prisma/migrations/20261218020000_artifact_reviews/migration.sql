SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE review_subjects (
  ref TEXT PRIMARY KEY CHECK (ref ~ '^[0-9a-f]{32}$'),
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  domain TEXT NOT NULL,
  subject TEXT NOT NULL
);
CREATE UNIQUE INDEX review_subjects_tenant_id_domain_subject_key ON review_subjects(tenant_id,domain,subject);
ALTER TABLE review_subjects ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON review_subjects USING (tenant_id = current_tenant_id() AND false);
-- Isolated from ordinary approvals: no legacy decision or resume path.
CREATE TABLE artifact_reviews (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refs JSONB NOT NULL,
  revision TEXT NOT NULL,
  action_hash TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at TIMESTAMPTZ(3) NOT NULL,
  reviewed_at TIMESTAMPTZ(3),
  closed_at TIMESTAMPTZ(3),
  decision TEXT CHECK (decision IN ('APPROVED','REJECTED','INVALIDATED')),
  receipt_ref TEXT,
  CHECK ((closed_at IS NULL) = (decision IS NULL)),
  CHECK ((receipt_ref IS NULL) = (decision IS NULL OR decision = 'INVALIDATED')),
  CHECK (receipt_ref IS NULL OR (reviewed_at IS NOT NULL AND reviewed_at <= closed_at AND closed_at < expires_at))
);
CREATE UNIQUE INDEX artifact_reviews_revision_key ON artifact_reviews(revision);
CREATE UNIQUE INDEX artifact_reviews_nonce_key ON artifact_reviews(nonce);
CREATE UNIQUE INDEX artifact_reviews_receipt_ref_key ON artifact_reviews(receipt_ref);
CREATE INDEX artifact_reviews_tenant_id_run_id_idx ON artifact_reviews(tenant_id, run_id);
ALTER TABLE artifact_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON artifact_reviews USING (tenant_id = current_tenant_id() AND false);
CREATE FUNCTION guard_artifact_review() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.closed_at IS NOT NULL THEN NEW.closed_at := clock_timestamp(); END IF;
  IF OLD.closed_at IS NOT NULL OR
     (to_jsonb(NEW) - ARRAY['reviewed_at','closed_at','decision','receipt_ref']) IS DISTINCT FROM
     (to_jsonb(OLD) - ARRAY['reviewed_at','closed_at','decision','receipt_ref']) OR
     (NEW.reviewed_at IS DISTINCT FROM OLD.reviewed_at AND
       (OLD.reviewed_at IS NOT NULL OR NEW.closed_at IS NOT NULL)) OR
     (NEW.decision IS DISTINCT FROM 'INVALIDATED' AND clock_timestamp() >= OLD.expires_at) THEN
    RAISE EXCEPTION 'immutable or expired review';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER artifact_review_transition BEFORE UPDATE ON artifact_reviews
  FOR EACH ROW EXECUTE FUNCTION guard_artifact_review();
COMMIT;
