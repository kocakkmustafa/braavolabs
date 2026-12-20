-- Schema batch (AJS-03 request 1, MAL-01 request 1). Additive only, no data change.
-- Optional monthly budget for one agent on the customer's own spend.
-- NULL = not set; 0 = paid calls OFF for this agent.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE agents ADD COLUMN monthly_budget_usd NUMERIC(12,2);
-- NOT VALID: every existing row is NULL (column just added); new and changed rows are checked.
ALTER TABLE agents ADD CONSTRAINT agents_monthly_budget_usd_check
  CHECK (monthly_budget_usd IS NULL OR monthly_budget_usd >= 0) NOT VALID;
COMMIT;
