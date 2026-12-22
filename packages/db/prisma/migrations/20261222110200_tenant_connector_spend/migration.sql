-- Schema batch 4 (ENT-06 option 1). Additive only. Moves the running cost of a
-- connector install out of tenant_connectors, whose row version is part of the MCP
-- authority hash: today every paid call makes the install's bindings stale.
--
-- Values written between this migration and the code change: the trigger below is
-- created before the copy, in one transaction, and carries every later change of
-- tenant_connectors.spend_usd over as a difference, so no amount is lost while old
-- code still writes the old column. Existing connector rows are read, not changed.
-- New code writes the new table only: writing both counts the amount twice.
-- New code's writes are NOT carried back into the old column. An old instance that
-- still runs beside new ones therefore checks the cap against too low a value: move
-- the readers first, the writers in a later deploy. Rolling the code back after
-- that needs a copy in the other direction first.
--
-- No foreign key to tenants: tenant_connectors has none either, and a leftover row
-- of a deleted tenant must not fail this migration. The row lives with its install.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE tenant_connector_spend (
  installation_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  spend_usd NUMERIC(10,2) NOT NULL DEFAULT 0,
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT tenant_connector_spend_pkey PRIMARY KEY (installation_id),
  CONSTRAINT tenant_connector_spend_installation_id_fkey FOREIGN KEY (installation_id)
    REFERENCES tenant_connectors(id) ON DELETE CASCADE ON UPDATE NO ACTION
);
CREATE INDEX tenant_connector_spend_tenant_id_idx ON tenant_connector_spend(tenant_id);
ALTER TABLE tenant_connector_spend ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON tenant_connector_spend USING (tenant_id = current_tenant_id());

-- Every install gets its row here, so a reader never has to treat a missing row as 0.
CREATE FUNCTION mirror_connector_spend() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    INSERT INTO public.tenant_connector_spend (installation_id, tenant_id, spend_usd)
      VALUES (NEW.id, NEW.tenant_id, NEW.spend_usd);
  ELSE
    UPDATE public.tenant_connector_spend
      SET spend_usd = greatest(0, spend_usd + NEW.spend_usd - OLD.spend_usd), updated_at = now()
      WHERE installation_id = NEW.id;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION mirror_connector_spend() FROM PUBLIC;
CREATE TRIGGER mirror_connector_spend_insert AFTER INSERT ON tenant_connectors
  FOR EACH ROW EXECUTE FUNCTION mirror_connector_spend();
CREATE TRIGGER mirror_connector_spend_update AFTER UPDATE OF spend_usd ON tenant_connectors
  FOR EACH ROW WHEN (OLD.spend_usd IS DISTINCT FROM NEW.spend_usd) EXECUTE FUNCTION mirror_connector_spend();

INSERT INTO tenant_connector_spend (installation_id, tenant_id, spend_usd)
  SELECT id, tenant_id, spend_usd FROM tenant_connectors;

-- The runtime role changes the amount only. A row cannot be moved to another
-- install or tenant, and cannot be dropped to start a cap over while the install exists.
CREATE FUNCTION guard_connector_spend() RETURNS trigger LANGUAGE plpgsql
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    PERFORM 1 FROM public.tenant_connectors WHERE id = NEW.installation_id AND tenant_id = NEW.tenant_id;
    IF NOT FOUND THEN RAISE EXCEPTION 'unknown connector install'; END IF;
  ELSIF (NEW.installation_id, NEW.tenant_id) IS DISTINCT FROM (OLD.installation_id, OLD.tenant_id) THEN
    RAISE EXCEPTION 'immutable connector spend key';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION guard_connector_spend() FROM PUBLIC;
CREATE TRIGGER guard_connector_spend BEFORE INSERT OR UPDATE ON tenant_connector_spend
  FOR EACH ROW EXECUTE FUNCTION guard_connector_spend();
CREATE TRIGGER retain_connector_spend BEFORE DELETE ON tenant_connector_spend
  FOR EACH ROW EXECUTE FUNCTION retain_ledger_row('tenant_connectors', 'installation_id');
COMMIT;
