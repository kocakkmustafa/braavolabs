-- Words with the rejection of a plan or spec (KOD-07). Additive: three columns that start empty and a wider guard. A server that
-- does not know them goes on as before: it never names them, and the guard takes its writes unchanged.
-- The words are private: never logged, set only together with the rejection they belong to, and erased once the computer read
-- them or when their time is over. Their digest stays, as the digest of the text does.
-- Rights come from packages/db/scripts/artifact-review-grants.sql, run AFTER an API whose pairing-bootstrap.ts allows them.
-- Way back, as the owner: run the undo lines of that script, put the body of guard_artifact_draft() from 20261223000000 back, then
--   ALTER TABLE artifact_drafts DROP COLUMN words, DROP COLUMN words_digest, DROP COLUMN takes_words;
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE artifact_drafts
  -- Set at publishing: the computer that published can show words.
  ADD COLUMN takes_words BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN words_digest TEXT NULL CHECK (words_digest ~ '^[0-9a-f]{64}$'),
  ADD COLUMN words TEXT NULL CONSTRAINT artifact_drafts_words CHECK (words IS NULL OR
    (char_length(words) BETWEEN 1 AND 1000 AND takes_words AND aborted_at IS NOT NULL AND words_digest IS NOT NULL));

CREATE OR REPLACE FUNCTION guard_artifact_draft() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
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
       OR NEW.words IS NOT NULL OR NEW.words_digest IS NOT NULL
       OR encode(sha256(convert_to(NEW.cleared_text, 'UTF8')), 'hex') <> NEW.digest THEN
      RAISE EXCEPTION 'invalid artifact draft';
    END IF;
    NEW.cleared_at := clock_timestamp();
    RETURN NEW;
  END IF;
  IF OLD.aborted_at IS NOT NULL THEN
    -- One change is left to an ended draft: its words are erased.
    IF OLD.words IS NULL OR NEW.words IS NOT NULL
       OR (to_jsonb(NEW) - 'words') IS DISTINCT FROM (to_jsonb(OLD) - 'words') THEN
      RAISE EXCEPTION 'immutable artifact draft';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.aborted_at IS NULL
     OR (to_jsonb(NEW) - ARRAY['aborted_at','cleared_text','words','words_digest']) IS DISTINCT FROM
        (to_jsonb(OLD) - ARRAY['aborted_at','cleared_text','words','words_digest']) THEN
    RAISE EXCEPTION 'immutable artifact draft';
  END IF;
  IF NEW.words IS NOT NULL OR NEW.words_digest IS NOT NULL THEN
    -- Only with the rejection of exactly this revision, which the same transaction wrote. One without the other is refused too:
    -- the digest of no words is NULL.
    PERFORM 1 FROM public.artifact_reviews r
      WHERE r.revision = NEW.revision::text AND r.tenant_id = NEW.tenant_id AND r.user_id = NEW.user_id
        AND r.run_id = NEW.run_id AND r.decision = 'REJECTED';
    IF NOT FOUND OR NOT NEW.takes_words OR NEW.words !~ '[^[:space:]]'
       OR NEW.words_digest IS DISTINCT FROM encode(sha256(convert_to(NEW.words, 'UTF8')), 'hex') THEN
      RAISE EXCEPTION 'invalid artifact words';
    END IF;
  END IF;
  NEW.aborted_at := clock_timestamp();
  NEW.cleared_text := NULL;
  RETURN NEW;
END;
$$;
COMMIT;
