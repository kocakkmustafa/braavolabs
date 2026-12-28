-- BRA-112, row security phase 2, second step: the owner of a tenant table is held to its policy as well.
--
-- NOT a migration: a step by hand after rls-owner.sql, in the order of docs/rls-phase2.md ("The owner's connection"). No policy
-- binds a superuser, so it counts from the moment the owner is an ordinary role: then every query of it is narrowed, and
-- pg_dump needs a superuser or a role with BYPASSRLS.
--
-- Only the tables behind the switch. The tables that are always closed (pairing, spend, permissions) are written by
-- SECURITY DEFINER functions of the owner that their policies do not name; forcing those would stop these functions.
-- Way back: rls-force-back.sql.

SET LOCAL lock_timeout = '10s';

DO $$
DECLARE t name;
BEGIN
  FOR t IN SELECT DISTINCT tablename FROM pg_policies WHERE schemaname = 'public' AND strpos(qual, 'rls_open()') > 0 LOOP
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
  END LOOP;
END $$;
