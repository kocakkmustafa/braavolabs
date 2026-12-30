-- Web subscriptions of deleted accounts that still have to be ended at the payment provider. Additive: one new table,
-- nothing existing changes, and an older server never touches it.
-- A row is written in the transaction that deletes the account and goes once the provider has confirmed the end. It holds the
-- id of the deleted tenant, by which the provider finds its customers, and the provider's own two ids; nothing of a person.
-- No foreign key: the row outlives its tenant.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE subscription_ends (
  id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  stripe_customer_id TEXT NULL,
  stripe_subscription_id TEXT NULL,
  -- A handful a day at most: 32 bits are enough.
  -- squawk-ignore prefer-bigint-over-int
  attempts INTEGER NOT NULL DEFAULT 1,
  next_attempt_at TIMESTAMPTZ(3) NOT NULL,
  -- Why it is still open: not_configured, refused, unknown, unread, pages_open, or ended until the last look. Never the provider's own text.
  last_outcome TEXT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT subscription_ends_pkey PRIMARY KEY (id),
  CONSTRAINT subscription_ends_target_check CHECK (stripe_customer_id IS NOT NULL OR stripe_subscription_id IS NOT NULL)
);
CREATE INDEX subscription_ends_next_attempt_at_idx ON subscription_ends(next_attempt_at);
CREATE INDEX subscription_ends_tenant_id_idx ON subscription_ends(tenant_id);
ALTER TABLE subscription_ends ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON subscription_ends USING (rls_open() OR tenant_id = current_tenant_id());
COMMIT;
