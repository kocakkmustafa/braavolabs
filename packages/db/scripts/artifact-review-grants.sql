-- KOD-07 (schema batch 5): lets the pairing executor keep cleared drafts and run an artifact
-- review. Run as owner after pairing-role-setup.sql and paired-delivery-grants.sql, and only
-- with an API whose pairing-bootstrap.ts allows these privileges: an older one refuses to
-- start with them. No DELETE anywhere; the policies give no other non-owner role a row.
-- Undo, before rolling the API back to a version without them (first erase the text nobody will come back for):
--   UPDATE artifact_drafts SET aborted_at = now(), cleared_text = NULL WHERE aborted_at IS NULL;
--   UPDATE artifact_drafts SET words = NULL WHERE words IS NOT NULL;
--   REVOKE ALL ON artifact_drafts, artifact_reviews, review_subjects FROM aicos_pairing;
--   REVOKE EXECUTE ON FUNCTION public.lock_artifact_review(text,text,text,text,text,text,text) FROM aicos_pairing;
--   REVOKE EXECUTE ON FUNCTION public.artifact_decision_audited(text,text,text) FROM aicos_pairing;
-- Undo only the words with a rejection (ARTIFACT_REVIEW_WORDS), before rolling back to an API that knows the rest but not them:
--   UPDATE artifact_drafts SET words = NULL WHERE words IS NOT NULL;
--   REVOKE UPDATE (words, words_digest) ON artifact_drafts FROM aicos_pairing;
BEGIN;
GRANT SELECT, INSERT, UPDATE (aborted_at, cleared_text, words, words_digest) ON artifact_drafts TO aicos_pairing;
-- The four outcome columns are not in the INSERT list: a review starts open.
GRANT SELECT, INSERT (id, run_id, tenant_id, user_id, refs, revision, action_hash, nonce, expires_at),
  UPDATE (reviewed_at, closed_at, decision, receipt_ref) ON artifact_reviews TO aicos_pairing;
GRANT SELECT, INSERT ON review_subjects TO aicos_pairing;
GRANT EXECUTE ON FUNCTION public.lock_artifact_review(text,text,text,text,text,text,text) TO aicos_pairing;
GRANT EXECUTE ON FUNCTION public.artifact_decision_audited(text,text,text) TO aicos_pairing;
COMMIT;
