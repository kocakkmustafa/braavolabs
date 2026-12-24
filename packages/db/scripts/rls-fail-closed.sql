-- BRA-112, row security phase 2: the switch that closes every tenant policy to a query without a tenant.
--
-- NOT a migration yet: it is the text for the next schema batch, and packages/db/tests/rls/60_fail_closed.test.sql runs it
-- inside a rolled-back transaction, so it cannot go stale. Why, order of the roll-out and rollback: docs/rls-phase2.md.
--
-- Changes nothing while the switch is off, except that a bound tenant sees only its own email_suppressions. Every policy keeps its own expression; only the escape
-- `current_tenant_id() IS NULL` becomes `rls_open()`, which is the same as long as `app.rls_fail_closed` is not on.
-- With the switch on, a query without a tenant sees and writes nothing unless its transaction declared
-- `app.system_scope` (lib/db.ts does that for runWithoutTenant when RLS_BIND_SYSTEM_SCOPE is "true").
-- A bound tenant always wins: system scope never widens a query that has one.
--
-- The policies are read from the catalog, so a table that arrives before this runs is covered as well. Running it twice
-- changes nothing. It takes ACCESS EXCLUSIVE on each table until commit; lock_timeout counts for each table and leaves
-- nothing half done.

SET LOCAL lock_timeout = '3s';

CREATE OR REPLACE FUNCTION public.rls_fail_closed() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT lower(coalesce(current_setting('app.rls_fail_closed', true), '')) IN ('on', 'true', '1');
$$;

CREATE OR REPLACE FUNCTION public.rls_open() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT public.current_tenant_id() IS NULL
     AND (NOT public.rls_fail_closed() OR coalesce(current_setting('app.system_scope', true), '') = 'on');
$$;

DO $$
DECLARE
  p record;
  escape constant text := '(current_tenant_id() IS NULL)';
BEGIN
  FOR p IN SELECT tablename, policyname, qual, with_check FROM pg_policies
            WHERE schemaname = 'public' AND (strpos(qual, escape) > 0 OR strpos(with_check, escape) > 0)
  LOOP
    EXECUTE format('ALTER POLICY %I ON public.%I', p.policyname, p.tablename)
      || coalesce(' USING (' || replace(p.qual, escape, 'rls_open()') || ')', '')
      || coalesce(' WITH CHECK (' || replace(p.with_check, escape, 'rls_open()') || ')', '');
  END LOOP;

  -- email_suppressions has a tenant but was left without a policy.
  IF NOT EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public' AND tablename = 'email_suppressions') THEN
    ALTER TABLE public.email_suppressions ENABLE ROW LEVEL SECURITY;
    CREATE POLICY tenant_rls ON public.email_suppressions USING (rls_open() OR tenant_id = current_tenant_id());
  END IF;

  -- `IS NOT NULL` (tenants_delete) only narrows. Anything else that still asks for "no tenant" is an open door.
  IF EXISTS (SELECT 1 FROM pg_policies WHERE schemaname = 'public'
              AND (qual ~ 'current_tenant_id\(\) IS NULL' OR with_check ~ 'current_tenant_id\(\) IS NULL')) THEN
    RAISE EXCEPTION 'a policy still opens without a tenant';
  END IF;
END $$;
