-- Shared helpers for the RLS pgTAP suite (BRA-112). Included with `\ir` from
-- each test file, inside that file's BEGIN … ROLLBACK, so nothing persists.
--
-- pg_temp.q(tenant, mode, sql [, system]) runs ONE scalar statement as the
-- runtime role `aicos_app` (subject to RLS) with the session GUCs the API sets:
--   tenant  → app.tenant_id   (NULL/'' = no tenant bound)
--   mode    → 'legacy' (app.rls_fail_closed off) | 'closed' (on)
--   system  → app.system_scope on (what lib/db.ts sets for runWithoutTenant)
-- It returns the scalar as text, or 'ERR:<sqlstate>' when the statement fails
-- (e.g. 42501 for a WITH CHECK violation). Assertions stay plain pgTAP `is()`
-- calls made by the owner; only the probed statement runs under RLS.

SET LOCAL search_path = tap, public;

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
  SET LOCAL ROLE aicos_app;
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
