-- Schema batch 6 (BIL-01). The desktop asks for unsettled effects every 5 s, the server sweeps them
-- every 30 s. Alone in its file: a concurrent build cannot run in a transaction. A failed build
-- leaves an INVALID index: drop it before the retry.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS execution_effects_tenant_unsettled
  ON execution_effects(tenant_id, dispatched_at) WHERE settled_at IS NULL;
