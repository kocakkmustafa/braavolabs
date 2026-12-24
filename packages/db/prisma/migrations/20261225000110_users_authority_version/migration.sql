-- GUV-02: the version of a person's authority. Connector bindings and standing permissions are pinned to it instead of
-- to the row version (xmin), so that an ordinary sign-out, which only raises token_version, does not end them.
-- It is raised by EVERY change of the row except that one, also by a column added later and by a write that restores or
-- repeats a value. So it notices all that the row version noticed; the exception is named here and nowhere else.
SET lock_timeout = '3s';
SET statement_timeout = '60s';
BEGIN;
-- A plain constant default: no table rewrite, every existing row reads 0.
ALTER TABLE users ADD COLUMN authority_version INTEGER DEFAULT 0;

CREATE FUNCTION raise_authority_version() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
DECLARE
  own text[] := ARRAY['token_version', 'updated_at', 'authority_version'];
  before integer;
  only_signed_out boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.token_version := COALESCE(NEW.token_version, 0);
    NEW.authority_version := COALESCE(NEW.authority_version, 0);
    RETURN NEW;
  END IF;
  -- An empty number would stay empty when it is raised, and the sessions would live on.
  NEW.token_version := COALESCE(NEW.token_version, OLD.token_version, 0);
  before := COALESCE(OLD.authority_version, 0);
  only_signed_out := NEW.token_version IS DISTINCT FROM COALESCE(OLD.token_version, 0)
    AND to_jsonb(NEW) - own IS NOT DISTINCT FROM to_jsonb(OLD) - own;
  -- A write may raise the version itself (a closed account). None can lower it.
  NEW.authority_version := GREATEST(COALESCE(NEW.authority_version, 0), before + CASE WHEN only_signed_out THEN 0 ELSE 1 END);
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION raise_authority_version() FROM PUBLIC;
CREATE TRIGGER authority_version BEFORE INSERT OR UPDATE ON users
  FOR EACH ROW EXECUTE FUNCTION raise_authority_version();
COMMIT;
