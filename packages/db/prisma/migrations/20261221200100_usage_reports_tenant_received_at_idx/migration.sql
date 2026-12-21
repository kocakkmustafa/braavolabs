-- Schema batch 3 (MAL-01 request 4): tenant-wide usage_reports reads by time
-- (daily quota count, tenant-period sum, tenant-wide unknown count) without a
-- company filter. Rows are retained, so without it they scan the tenant's whole
-- history. Standalone concurrent builds cannot include SET. Bound timeouts at session level.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS "usage_reports_tenant_id_received_at_idx"
  ON "usage_reports" ("tenant_id", "received_at");
