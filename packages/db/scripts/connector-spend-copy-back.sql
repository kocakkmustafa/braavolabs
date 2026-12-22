-- ENT-06 d: way back for CONNECTOR_SPEND_TABLE. Run by the table owner (psql -X -v ON_ERROR_STOP=1 -f ...), only
-- before rolling back to a release that still reads tenant_connectors.spend_usd, and only after the flag is OFF in
-- every process and the last call of a flag-ON process has ended. Safe to repeat; run it once more when the old
-- release is up, it then finds nothing or a late cost.
-- The first update fires the mirror trigger, which raises the new table again; the second one puts that right.
-- A changed install row makes its MCP bindings stale: they must be issued again.
-- row_security off: a role that would see only part of the rows gets an error, not a silent copy of nothing.
BEGIN;
SET LOCAL lock_timeout = '3s';
SET LOCAL row_security = off;
LOCK TABLE tenant_connectors, tenant_connector_spend IN SHARE ROW EXCLUSIVE MODE;
UPDATE tenant_connectors i SET spend_usd = s.spend_usd
  FROM tenant_connector_spend s WHERE s.installation_id = i.id AND i.spend_usd IS DISTINCT FROM s.spend_usd;
UPDATE tenant_connector_spend s SET spend_usd = i.spend_usd
  FROM tenant_connectors i WHERE i.id = s.installation_id AND s.spend_usd IS DISTINCT FROM i.spend_usd;
COMMIT;
-- must print 0
SELECT count(*) AS different FROM tenant_connectors i LEFT JOIN tenant_connector_spend s ON s.installation_id = i.id
  WHERE s.spend_usd IS DISTINCT FROM i.spend_usd;
