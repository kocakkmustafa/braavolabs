SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN ISOLATION LEVEL READ COMMITTED;
-- Refuse a tenant-filtered view. Only the migration role may reconcile the catalog.
SET LOCAL row_security = off;
-- Match install order. Wait for in-flight writers before taking the count snapshot.
-- Block SELECT FOR UPDATE too. A rating locks the row before upgrading to a write.
LOCK TABLE company_templates, template_installs IN EXCLUSIVE MODE;

-- Rank only evidenced installs. No inference from legacy counters or company IDs.
WITH totals AS (
  SELECT t.id, count(DISTINCT i.tenant_id)::integer AS verified
  FROM company_templates t
  LEFT JOIN template_installs i ON i.template_id = t.id
  GROUP BY t.id
)
UPDATE company_templates AS target
SET install_count = totals.verified
FROM totals
WHERE target.id = totals.id AND target.install_count <> totals.verified;
COMMIT;
