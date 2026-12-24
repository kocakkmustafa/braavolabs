-- GUV-02: the number a session is issued under. Raising it ends every session of the person.
-- A plain constant default: no table rewrite, every existing row reads 0.
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
ALTER TABLE users ADD COLUMN token_version INTEGER DEFAULT 0;
