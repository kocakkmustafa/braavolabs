-- Web subscriptions of deleted accounts that still have to be ended at the payment provider. Additive: one new table,
-- nothing existing changes, and an older server never touches it.
-- A row is written in the transaction that deletes the account and goes as soon as the provider confirms the end. It holds
-- the provider's own two ids and no reference to a tenant or person, so it has no foreign key and no row-level security.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE subscription_ends (
  id TEXT NOT NULL,
  stripe_customer_id TEXT NULL,
  stripe_subscription_id TEXT NULL,
  -- A handful a day at most: 32 bits are enough.
  -- squawk-ignore prefer-bigint-over-int
  attempts INTEGER NOT NULL DEFAULT 1,
  next_attempt_at TIMESTAMPTZ(3) NOT NULL,
  -- Why it is still open: not_configured, refused, unknown, unread. Never the provider's own text.
  last_outcome TEXT NULL,
  created_at TIMESTAMPTZ(3) NOT NULL DEFAULT clock_timestamp(),
  CONSTRAINT subscription_ends_pkey PRIMARY KEY (id),
  CONSTRAINT subscription_ends_target_check CHECK (stripe_customer_id IS NOT NULL OR stripe_subscription_id IS NOT NULL)
);
CREATE INDEX subscription_ends_next_attempt_at_idx ON subscription_ends(next_attempt_at);
COMMIT;
