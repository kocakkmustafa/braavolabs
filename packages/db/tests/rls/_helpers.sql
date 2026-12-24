-- Shared helpers for the tenant-isolation pgTAP suite. Included with `\ir` from
-- each test file, inside that file's BEGIN … ROLLBACK, so nothing persists.
--
-- The suite probes the policies as a role that is subject to RLS. It creates its
-- own throwaway role (`rls_probe`, NOSUPERUSER, NOBYPASSRLS, rolled back with the
-- transaction), so it does not depend on any application role existing.
--
-- pg_temp.q(tenant, mode, sql [, system]) runs ONE scalar statement as that role
-- with the session GUCs the API sets:
--   tenant  → app.tenant_id   (NULL/'' = no tenant bound)
--   mode    → 'legacy' (app.rls_fail_closed off) | 'closed' (on)
--   system  → app.system_scope on
-- (The 'closed' mode and the system flag only matter with the fail-closed
-- switch of 60_fail_closed.test.sql; the other files ignore both GUCs.) The role is
-- created with CREATE ROLE and entered with SET ROLE, so run the suite as a
-- superuser; the role is cluster-wide, so do not run two suites in one cluster
-- at the same time.
-- It returns the scalar as text, or 'ERR:<sqlstate>' when the statement fails
-- (e.g. 42501 for a WITH CHECK violation). Assertions stay plain pgTAP `is()`
-- calls made by the owner; only the probed statement runs under RLS.

SET LOCAL search_path = tap, public;

CREATE ROLE rls_probe NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
GRANT USAGE ON SCHEMA public TO rls_probe;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO rls_probe;

CREATE FUNCTION pg_temp.q(p_tenant text, p_mode text, p_sql text, p_system boolean DEFAULT false)
RETURNS text LANGUAGE plpgsql AS $$
DECLARE
  r text;
  s_tenant text := coalesce(current_setting('app.tenant_id', true), '');
  s_closed text := coalesce(current_setting('app.rls_fail_closed', true), '');
  s_system text := coalesce(current_setting('app.system_scope', true), '');
BEGIN
  PERFORM set_config('app.tenant_id', coalesce(p_tenant, ''), true);
  PERFORM set_config('app.rls_fail_closed', CASE WHEN p_mode = 'closed' THEN 'on' ELSE 'off' END, true);
  PERFORM set_config('app.system_scope', CASE WHEN p_system THEN 'on' ELSE 'off' END, true);
  SET LOCAL ROLE rls_probe;
  BEGIN
    EXECUTE p_sql INTO r;
  EXCEPTION WHEN OTHERS THEN
    r := 'ERR:' || SQLSTATE;
  END;
  RESET ROLE;
  PERFORM set_config('app.tenant_id', s_tenant, true);
  PERFORM set_config('app.rls_fail_closed', s_closed, true);
  PERFORM set_config('app.system_scope', s_system, true);
  RETURN r;
END $$;
