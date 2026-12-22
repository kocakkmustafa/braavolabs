-- Schema batch 4 (AJS-10 c R1). Additive only: one SELECT policy.
-- A Telegram update names a chat, not a tenant. Only the webhook resolves the
-- live link in system scope before binding its tenant, like slack_lookup in
-- 20261219160000. Writes stay tenant-bound. The pairing executor never uses the
-- system branch (as in 20261218142000): its table grants (telegram-gate-grants.sql)
-- must not become a cross-tenant read.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE POLICY telegram_lookup ON telegram_links FOR SELECT
  USING (current_user <> 'aicos_pairing' AND current_setting('app.system_scope', true) = 'on');
COMMIT;
