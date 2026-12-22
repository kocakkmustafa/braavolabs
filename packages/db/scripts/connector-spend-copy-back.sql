-- ENT-06 d: way back for CONNECTOR_SPEND_TABLE. Run by the table owner, only before rolling back to a
-- release that still reads tenant_connectors.spend_usd, and only after the flag is OFF in every process.
-- The first update fires the mirror trigger, which raises the new table again; the second one puts that right.
-- Safe to repeat. A changed install row makes its MCP bindings stale: they must be issued again.
BEGIN;
SET LOCAL lock_timeout = '3s';
LOCK TABLE tenant_connectors, tenant_connector_spend IN SHARE ROW EXCLUSIVE MODE;
UPDATE tenant_connectors i SET spend_usd = s.spend_usd
  FROM tenant_connector_spend s WHERE s.installation_id = i.id AND i.spend_usd IS DISTINCT FROM s.spend_usd;
UPDATE tenant_connector_spend s SET spend_usd = i.spend_usd
  FROM tenant_connectors i WHERE i.id = s.installation_id AND s.spend_usd IS DISTINCT FROM i.spend_usd;
COMMIT;
