-- Schema batch 5 (KOD-02, EK1-06). Additive. name = a label the owner gives, never proof of
-- identity. app = desktop or CLI as signed at enrollment; NULL = enrolled before the field.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE executor_credentials
  ADD COLUMN name TEXT,
  ADD COLUMN app TEXT;
ALTER TABLE executor_credentials
  ADD CONSTRAINT executor_credentials_name_check
    CHECK (char_length(name) BETWEEN 1 AND 64 AND name = btrim(name) AND name !~ '[[:cntrl:]]') NOT VALID,
  ADD CONSTRAINT executor_credentials_app_check CHECK (app IN ('desktop','cli')) NOT VALID;
-- Signed at enrollment, never edited afterwards.
CREATE FUNCTION guard_executor_app() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  RAISE EXCEPTION 'immutable executor app';
END;
$$;
REVOKE ALL ON FUNCTION guard_executor_app() FROM PUBLIC;
CREATE TRIGGER guard_executor_app BEFORE UPDATE OF app ON executor_credentials
  FOR EACH ROW WHEN (NEW.app IS DISTINCT FROM OLD.app) EXECUTE FUNCTION guard_executor_app();
COMMIT;
