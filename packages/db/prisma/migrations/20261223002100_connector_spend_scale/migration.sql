-- Schema batch 5 (ENT-06). Six decimals instead of two, still eight digits before the point:
-- every stored value fits and stays the same. A reported cost below half a cent was rounded to
-- 0 and never reached the cap. The old column tenant_connectors.spend_usd keeps its two
-- decimals, so an amount carried over by the mirror still counts in cents.
-- The table is rewritten under an exclusive lock: one short row per connector install.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- migration-safety: contract-step the type only gets wider, and no released code reads or writes this table
-- squawk-ignore changing-column-type
ALTER TABLE tenant_connector_spend ALTER COLUMN spend_usd TYPE NUMERIC(14,6);
COMMIT;
