-- Words with the rejection of a plan or spec (migration 20270101120000_artifact_draft_words): what the guard and the checks of
-- artifact_drafts say, as the owner, without RLS in front. The pairing role itself is in
-- packages/api/src/modules/approval/__tests__/artifact-review-mount.db.test.ts. Rolled back.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
\ir _fixtures.sql
SELECT * FROM no_plan();
CREATE FUNCTION pg_temp.o(sql text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN EXECUTE sql; RETURN 'ok'; EXCEPTION WHEN OTHERS THEN RETURN 'ERR:' || SQLSTATE; END $f$;
CREATE FUNCTION pg_temp.sha(t text) RETURNS text LANGUAGE sql AS $f$ SELECT encode(sha256(convert_to(t, 'UTF8')), 'hex') $f$;
CREATE FUNCTION pg_temp.rev(n int) RETURNS text LANGUAGE sql AS $f$ SELECT '00000000-0000-4000-8000-' || lpad(n::text, 12, '0') $f$;
UPDATE runs SET tenant_id = 'rls-ta', owner_user_id = 'rls-u-a', status = 'WAITING_APPROVAL' WHERE id = 'rls-ru-a';
SET LOCAL session_replication_role = replica;
INSERT INTO pairing_sessions (id, tenant_id, user_id, side, authenticated_at, expires_at) VALUES
  ('rls-ps-a', 'rls-ta', 'rls-u-a', 'owner', now() - interval '1 minute', now() + interval '1 hour');
SET LOCAL session_replication_role = origin;
-- As a server writes it that does not know the columns, and as one that does.
CREATE FUNCTION pg_temp.draft(n int, more text DEFAULT '', vals text DEFAULT '') RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.o(format('insert into artifact_drafts (tenant_id, user_id, run_id, session_id, draft_session_id, kind, revision, digest, cleared_text%s)
    values (''rls-ta'', ''rls-u-a'', ''rls-ru-a'', ''rls-ps-a'', ''cli'', ''PLAN'', %L, %L, ''plan''%s)', more, pg_temp.rev(n), pg_temp.sha('plan'), vals)) $f$;
CREATE FUNCTION pg_temp.decided(n int, decision text) RETURNS text LANGUAGE plpgsql AS $f$
BEGIN
  INSERT INTO artifact_reviews (id, run_id, tenant_id, user_id, refs, revision, action_hash, nonce, expires_at)
    VALUES ('rls-av-' || n, 'rls-ru-a', 'rls-ta', 'rls-u-a', '{}', pg_temp.rev(n), 'v1:x', 'nonce-' || n, now() + interval '1 hour');
  UPDATE artifact_reviews SET reviewed_at = now() WHERE id = 'rls-av-' || n;
  UPDATE artifact_reviews SET closed_at = now(), decision = decided.decision, receipt_ref = CASE decided.decision WHEN 'INVALIDATED' THEN NULL ELSE 'r-' || n END WHERE id = 'rls-av-' || n;
  RETURN 'ok';
END $f$;
CREATE FUNCTION pg_temp.close(n int, words text, digest text DEFAULT NULL) RETURNS text LANGUAGE sql AS $f$
  SELECT pg_temp.o(format('update artifact_drafts set aborted_at = now(), cleared_text = null, words = %L, words_digest = %L where revision = %L',
    words, coalesce(digest, pg_temp.sha(words)), pg_temp.rev(n))) $f$;

SELECT is(pg_temp.draft(1), 'ok', 'a server that does not know the columns publishes as before');
SELECT is((SELECT takes_words::text || coalesce(words, '-') || coalesce(words_digest, '-') FROM artifact_drafts), 'false--', 'and the row takes no words');
SELECT is(pg_temp.decided(1, 'REJECTED'), 'ok', 'a rejection');
SELECT is(pg_temp.close(1, 'no'), 'ERR:P0001', 'no words for a computer that did not ask for them');
SELECT is(pg_temp.o('update artifact_drafts set aborted_at = now(), cleared_text = null'), 'ok', 'it ends as before');
SELECT is(pg_temp.o('update artifact_drafts set words = null'), 'ERR:P0001', 'and without words nothing is left to change');

SELECT is(pg_temp.draft(2, ', takes_words, words', ', true, ''early'''), 'ERR:P0001', 'a draft never starts with words');
SELECT is(pg_temp.draft(2, ', takes_words, words_digest', format(', true, %L', repeat('a', 64))), 'ERR:P0001', 'nor with a digest of words');
SELECT is(pg_temp.draft(2, ', takes_words', ', true'), 'ok', 'it says that its computer takes them');
SELECT is(pg_temp.o('update artifact_drafts set takes_words = false where aborted_at is null'), 'ERR:P0001', 'that never changes');
SELECT is(pg_temp.o('update artifact_drafts set takes_words = false, aborted_at = now(), cleared_text = null where aborted_at is null'), 'ERR:P0001', 'not with its end either');
SELECT is(pg_temp.o('update artifact_drafts set cleared_text = ''other'' where aborted_at is null'), 'ERR:P0001', 'nor does its text');
SELECT is(pg_temp.close(2, 'no'), 'ERR:P0001', 'no words before the decision');
SELECT is(pg_temp.decided(2, 'APPROVED'), 'ok', 'an approval');
SELECT is(pg_temp.close(2, 'yes'), 'ERR:P0001', 'no words with an approval');
SELECT is(pg_temp.close(2, NULL, repeat('a', 64)), 'ERR:P0001', 'nor a digest alone');
SELECT is(pg_temp.o('update artifact_drafts set aborted_at = now(), cleared_text = null where aborted_at is null'), 'ok', 'an approval ends without them');

SELECT is(pg_temp.draft(3, ', takes_words', ', true'), 'ok', 'the next draft');
SELECT is(pg_temp.decided(3, 'INVALIDATED'), 'ok', 'withdrawn');
SELECT is(pg_temp.close(3, 'late'), 'ERR:P0001', 'no words with a withdrawal');
SELECT is(pg_temp.o('update artifact_drafts set aborted_at = now(), cleared_text = null where aborted_at is null'), 'ok', 'it ends without them');

SELECT is(pg_temp.draft(4, ', takes_words', ', true'), 'ok', 'the next draft');
SELECT is(pg_temp.decided(4, 'REJECTED'), 'ok', 'rejected');
SELECT is(pg_temp.close(4, 'split it', pg_temp.sha('other')), 'ERR:P0001', 'words that are not the signed ones are refused');
SELECT is(pg_temp.close(4, NULL, pg_temp.sha('split it')), 'ERR:P0001', 'nor their digest alone');
SELECT is(pg_temp.close(4, E' \n'), 'ERR:P0001', 'blank words too');
SELECT is(pg_temp.close(4, repeat('ğ', 1001)), 'ERR:23514', 'and more than 1000 characters');
SELECT is(pg_temp.close(4, repeat('ğ', 1000)), 'ok', '1000 are stored, with the rejection');
SELECT is(pg_temp.o('update artifact_drafts set words = ''other'' where words is not null'), 'ERR:P0001', 'they never change');
SELECT is(pg_temp.o('update artifact_drafts set words_digest = null, words = null where words is not null'), 'ERR:P0001', 'the digest stays');
SELECT is(pg_temp.o('update artifact_drafts set kind = ''SPEC'', words = null where words is not null'), 'ERR:P0001', 'nothing else changes with the erasing');
SELECT is(pg_temp.o('update artifact_drafts set words = null where words is not null'), 'ok', 'they are erased');
SELECT is(pg_temp.close(4, 'again'), 'ERR:P0001', 'and never come back');
SELECT is((SELECT (words IS NULL)::text || (words_digest = pg_temp.sha(repeat('ğ', 1000)))::text FROM artifact_drafts WHERE revision = pg_temp.rev(4)::uuid), 'truetrue', 'only the digest is left');

SELECT is(pg_temp.draft(5, ', takes_words', ', true'), 'ok', 'one more');
SELECT is(pg_temp.decided(5, 'REJECTED'), 'ok', 'rejected');
SELECT is(pg_temp.close(5, 'goes with the account'), 'ok', 'with words');
DELETE FROM users WHERE id = 'rls-u-a';
SELECT is((SELECT count(*)::int FROM artifact_drafts), 0, 'a deleted account takes its drafts and words along');

SELECT * FROM finish();
ROLLBACK;
