-- Schema batch (MOB-04 request 2): executor revocation ends live assignments by computer.
-- Standalone concurrent builds cannot include SET. Bound timeouts at session level.
-- squawk-ignore require-lock-timeout, require-statement-timeout
CREATE INDEX CONCURRENTLY IF NOT EXISTS execution_assignments_live_computer
  ON execution_assignments(tenant_id, computer_id) WHERE NOT ended;
