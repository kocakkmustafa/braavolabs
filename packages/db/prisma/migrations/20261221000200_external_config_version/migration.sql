-- Schema batch (ENT-10). Additive only, no data change.
-- A configuration version that only moves when the connection's configuration
-- changes, not on every poll (last_polled_at, status, cursor, last_error), so a
-- pending n8n control approval can bind it. Every new row and every change
-- draws from one sequence (starting above the legacy 1), so a disable/re-enable
-- round trip or a delete and re-insert under the same id never repeats a
-- version. The server maintains it alone.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE external_connections ADD COLUMN config_version BIGINT NOT NULL DEFAULT 1;
CREATE SEQUENCE external_connection_config_seq AS bigint START WITH 2;

-- Definer only so the runtime role needs no sequence privilege; it reads and
-- writes nothing but the sequence and the row it is given.
CREATE FUNCTION bump_external_config_version() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.config_version IS DISTINCT FROM 1 THEN RAISE EXCEPTION 'config_version is server-maintained'; END IF;
    NEW.config_version := nextval('public.external_connection_config_seq');
    RETURN NEW;
  END IF;
  IF NEW.config_version IS DISTINCT FROM OLD.config_version THEN
    RAISE EXCEPTION 'config_version is server-maintained';
  END IF;
  IF (NEW.id, NEW.tenant_id, NEW.company_id, NEW.platform, NEW.label, NEW.base_url, NEW.encrypted_credentials,
      NEW.poll_interval_sec, NEW.enabled) IS DISTINCT FROM
     (OLD.id, OLD.tenant_id, OLD.company_id, OLD.platform, OLD.label, OLD.base_url, OLD.encrypted_credentials,
      OLD.poll_interval_sec, OLD.enabled) THEN
    NEW.config_version := nextval('public.external_connection_config_seq');
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION bump_external_config_version() FROM PUBLIC;
CREATE TRIGGER external_config_version BEFORE INSERT OR UPDATE ON external_connections
  FOR EACH ROW EXECUTE FUNCTION bump_external_config_version();
COMMIT;
