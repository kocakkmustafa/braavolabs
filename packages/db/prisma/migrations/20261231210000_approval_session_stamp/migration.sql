-- Where an ordinary decision came from (ONY-13): the kind of client and the sign-in it was made with. Additive: two new
-- columns, NULL on every existing row, and an older server never reads or writes them.
-- They are NOT decided_channel and decided_client_id. Those two come only from a signed proof, and permissions trust them;
-- these are what the server saw of the session, not signed, and nothing may be allowed because of them. The last check
-- keeps the two apart: a decision with a proof carries no unsigned stamp.
-- decided_session is a SHA-256 of the sign-in's id, never the id itself.
-- Way back, as the owner: DROP the three constraints, then the two columns.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- NOT VALID: no scan of approvals under the lock; both columns are new and NULL, and every new or changed row is checked.
ALTER TABLE approvals
  ADD COLUMN decided_from TEXT,
  ADD COLUMN decided_session TEXT,
  ADD CONSTRAINT approvals_decided_from_check CHECK (decided_from IS NULL OR decided_from IN ('phone','web')) NOT VALID,
  ADD CONSTRAINT approvals_decided_session_check CHECK (decided_session IS NULL OR decided_session ~ '^[0-9a-f]{64}$') NOT VALID,
  ADD CONSTRAINT approvals_unsigned_stamp_check
    CHECK (decided_channel IS NULL OR (decided_from IS NULL AND decided_session IS NULL)) NOT VALID;
COMMIT;
