-- Structural guarantees of the tenant-policy catalog (no fixtures needed).
-- A new table must be classified on purpose: it either gets the tenant policy or
-- is added to the documented non-tenant list below.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
SELECT plan(15);

-- Helpers exist.
SELECT has_function('public', 'current_tenant_id', ARRAY[]::text[], 'current_tenant_id() exists');
SELECT has_function('public', 'app_system_scope', ARRAY[]::text[], 'app_system_scope() exists');
SELECT has_function('public', 'rls_fail_closed', ARRAY[]::text[], 'rls_fail_closed() exists');
SELECT has_function('public', 'rls_open', ARRAY[]::text[], 'rls_open() exists');

-- The runtime role is subject to RLS.
SELECT is((SELECT rolsuper FROM pg_roles WHERE rolname = 'aicos_app'), false, 'aicos_app is not a superuser');
SELECT is((SELECT rolbypassrls FROM pg_roles WHERE rolname = 'aicos_app'), false, 'aicos_app does not bypass RLS');

-- Tables deliberately WITHOUT a tenant policy: global catalogs, system-only
-- ledgers, the tenants table itself, and referrals (looked up across tenants by
-- design).
SELECT is(
  (SELECT array_agg(c.relname::text ORDER BY c.relname) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
      AND c.relname <> '_prisma_migrations' AND NOT c.relrowsecurity),
  ARRAY['bench_runs', 'bench_suites', 'company_templates', 'connectors', 'erasure_tombstones',
        'iap_webhook_deliveries', 'push_token_fences', 'referrals', 'skill_packages',
        'skill_publishers', 'skill_reports', 'skill_revocations', 'skill_versions',
        'stripe_webhook_events', 'tenants'],
  'the set of tables without RLS is exactly the documented list');

-- Anything that carries a tenant or company reference must be under RLS.
SELECT is(
  (SELECT count(*)::int FROM information_schema.columns k
     JOIN pg_class c ON c.relname = k.table_name AND c.relnamespace = 'public'::regnamespace
    WHERE k.table_schema = 'public' AND k.column_name IN ('tenant_id', 'company_id')
      AND c.relkind = 'r' AND NOT c.relrowsecurity),
  0, 'no table with a tenant_id or company_id column is left without RLS');

-- Every RLS table is FORCEd, so a non-superuser owner is filtered too.
SELECT is((SELECT count(*)::int FROM pg_class WHERE relnamespace = 'public'::regnamespace
             AND relkind = 'r' AND relrowsecurity AND NOT relforcerowsecurity),
          0, 'every RLS table has FORCE ROW LEVEL SECURITY');

-- Exactly one policy per RLS table: tenant_rls, all commands, all roles.
SELECT is((SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
             AND c.relkind = 'r' AND c.relrowsecurity
             AND (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) <> 1),
          0, 'every RLS table has exactly one policy');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public'
             AND (policyname <> 'tenant_rls' OR cmd <> 'ALL' OR roles <> ARRAY['public']::name[])),
          0, 'every policy is tenant_rls FOR ALL TO PUBLIC');

-- Fail-open is gone from the policy text: every policy goes through rls_open(),
-- and none still carries a bare `current_tenant_id() IS NULL` escape.
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public'
             AND (qual IS NULL OR qual NOT LIKE '%rls_open()%')),
          0, 'every policy has a USING expression that goes through rls_open()');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public'
             AND (qual LIKE '%current_tenant_id() IS NULL%' OR coalesce(with_check, '') LIKE '%current_tenant_id() IS NULL%')),
          0, 'no policy keeps the bare "current_tenant_id() IS NULL" escape');

-- An explicit WITH CHECK exists only where it was written on purpose (update this
-- list together with any new one), and it goes through rls_open() as well.
SELECT is((SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_policies
            WHERE schemaname = 'public' AND with_check IS NOT NULL),
          ARRAY['google_purchase_aliases', 'push_sessions'],
          'only the two documented tables carry an explicit WITH CHECK');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public'
             AND with_check IS NOT NULL AND with_check NOT LIKE '%rls_open()%'),
          0, 'an explicit WITH CHECK goes through rls_open()');

SELECT * FROM finish();
ROLLBACK;
