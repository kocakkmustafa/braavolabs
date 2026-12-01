-- Structural guarantees of the tenant-policy catalog as it stands today (no
-- fixtures needed). A new table must be classified on purpose: it either gets
-- the tenant policy or is added to the documented list below.
\set ON_ERROR_STOP on
BEGIN;
\ir _helpers.sql
SELECT plan(8);

SELECT has_function('public', 'current_tenant_id', ARRAY[]::text[], 'current_tenant_id() exists');

-- Tables deliberately WITHOUT a tenant policy: global catalogs, system-only
-- ledgers, the tenants table itself, referrals (looked up across tenants by
-- design) and email_suppressions (policy still to come).
SELECT is(
  (SELECT array_agg(c.relname::text ORDER BY c.relname) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
      AND c.relname <> '_prisma_migrations' AND NOT c.relrowsecurity),
  ARRAY['bench_runs', 'bench_suites', 'company_templates', 'connectors', 'email_suppressions',
        'erasure_tombstones', 'iap_webhook_deliveries', 'push_token_fences', 'referrals',
        'skill_packages', 'skill_publishers', 'skill_reports', 'skill_revocations',
        'skill_versions', 'stripe_webhook_events', 'tenants'],
  'the set of tables without RLS is exactly the documented list');

-- Anything that carries a tenant or company reference is under RLS, except the
-- one documented table above.
SELECT is(
  (SELECT array_agg(c.relname::text ORDER BY c.relname)
     FROM information_schema.columns k
     JOIN pg_class c ON c.relname = k.table_name AND c.relnamespace = 'public'::regnamespace
    WHERE k.table_schema = 'public' AND k.column_name IN ('tenant_id', 'company_id')
      AND c.relkind = 'r' AND NOT c.relrowsecurity),
  ARRAY['email_suppressions'],
  'only email_suppressions has a tenant_id column without RLS');

-- Exactly one policy per RLS table: tenant_rls, all commands, all roles.
SELECT is((SELECT count(*)::int FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
             AND c.relkind = 'r' AND c.relrowsecurity
             AND (SELECT count(*) FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname) <> 1),
          0, 'every RLS table has exactly one policy');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public'
             AND (policyname <> 'tenant_rls' OR cmd <> 'ALL' OR roles <> ARRAY['public']::name[])),
          0, 'every policy is tenant_rls FOR ALL TO PUBLIC');

-- Every policy compares against current_tenant_id().
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public'
             AND (qual IS NULL OR qual NOT LIKE '%current_tenant_id()%')),
          0, 'every policy has a USING expression keyed on current_tenant_id()');

-- An explicit WITH CHECK exists only where it was written on purpose, and it is
-- keyed on the tenant as well (elsewhere WITH CHECK defaults to USING).
SELECT is((SELECT array_agg(tablename::text ORDER BY tablename) FROM pg_policies
            WHERE schemaname = 'public' AND with_check IS NOT NULL),
          ARRAY['google_purchase_aliases', 'push_sessions'],
          'only the two documented tables carry an explicit WITH CHECK');
SELECT is((SELECT count(*)::int FROM pg_policies WHERE schemaname = 'public'
             AND with_check IS NOT NULL AND with_check NOT LIKE '%current_tenant_id()%'),
          0, 'an explicit WITH CHECK is keyed on current_tenant_id()');

SELECT * FROM finish();
ROLLBACK;
