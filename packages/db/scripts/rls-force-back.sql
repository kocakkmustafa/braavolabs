-- BRA-112, row security phase 2: the way back of rls-force.sql. The owner of a tenant table is exempt from its policy again.
--
-- Run by the superuser or the owner of the tables, in one transaction:
--   psql "<connection>" -X -1 -v ON_ERROR_STOP=1 -f packages/db/scripts/rls-force-back.sql
-- The same tables as rls-force.sql and no other: a table that a migration forced for itself stays forced. No row changes, the
-- policies stay, every other role is held as before. Running it twice changes nothing.

SET LOCAL lock_timeout = '10s';

DO $$
DECLARE t name;
BEGIN
  FOR t IN SELECT DISTINCT tablename FROM pg_policies WHERE schemaname = 'public' AND strpos(qual, 'rls_open()') > 0 LOOP
    EXECUTE format('ALTER TABLE public.%I NO FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;

ALTER FUNCTION public.retain_ledger_row() RESET app.system_scope;
ALTER FUNCTION public.retain_ledger_row() RESET app.tenant_id;
ALTER FUNCTION public.bump_permission_epoch() RESET app.system_scope;
ALTER FUNCTION public.bump_permission_epoch() RESET app.tenant_id;
