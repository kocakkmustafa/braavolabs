-- BRA-112, row security phase 2, second step: the owner of a tenant table is held to its policy as well.
--
-- NOT a migration yet (see rls-fail-closed.sql, which must have run first). Today it changes nothing in production: the owner
-- there is a superuser, which no policy binds, and the API does not connect as the owner. It counts from the day the owner
-- is an ordinary role: then every query of it is narrowed, switch on or off, and pg_dump needs a role with BYPASSRLS.
--
-- Only the tables behind the switch. The tables that are always closed (pairing, spend, permissions) are written by
-- SECURITY DEFINER functions of the owner that their policies do not name; forcing those would stop these functions.
-- Rollback: the same loop with NO FORCE (docs/rls-phase2.md).

SET LOCAL lock_timeout = '10s';

DO $$
DECLARE t name;
BEGIN
  FOR t IN SELECT DISTINCT tablename FROM pg_policies WHERE schemaname = 'public' AND strpos(qual, 'rls_open()') > 0 LOOP
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
