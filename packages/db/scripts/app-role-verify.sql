-- BRA-174: read-only check of the restricted runtime role `aicos_app`.
-- Prints `key=value` lines only (booleans and counts; no role passwords, no data, no DSN).
-- Runs as any role that can read the catalogs (the owner is fine). Changes nothing.
--
--   psql "<connection>" -X -At -f packages/db/scripts/app-role-verify.sql
--
-- Expected values before and after the switch are in packages/db/docs/app-role-cutover.md §7.
-- Every privilege test is behind a role-exists guard, so the script also runs (and reports
-- app_role_exists=false) on a database where the role has not been created yet.
--
-- NOTE on has_*_privilege: a comma list means "ANY of these", so every privilege that must
-- ALL be present is tested one by one and combined with AND here.

WITH r AS (SELECT * FROM pg_roles WHERE rolname = 'aicos_app'),
     owner_of_tables AS (  -- the role that owns most public tables (the migration owner)
       SELECT relowner AS oid FROM pg_class
        WHERE relnamespace = 'public'::regnamespace AND relkind = 'r'
        GROUP BY relowner ORDER BY count(*) DESC LIMIT 1)
SELECT 'app_role_exists=' || (SELECT count(*) > 0 FROM r)::text
UNION ALL SELECT 'app_role_login='       || coalesce((SELECT rolcanlogin    FROM r), false)::text
UNION ALL SELECT 'app_role_superuser='   || coalesce((SELECT rolsuper       FROM r), false)::text
UNION ALL SELECT 'app_role_bypassrls='   || coalesce((SELECT rolbypassrls   FROM r), false)::text
UNION ALL SELECT 'app_role_createdb='    || coalesce((SELECT rolcreatedb    FROM r), false)::text
UNION ALL SELECT 'app_role_createrole='  || coalesce((SELECT rolcreaterole  FROM r), false)::text
UNION ALL SELECT 'app_role_replication=' || coalesce((SELECT rolreplication FROM r), false)::text
UNION ALL SELECT 'app_role_inherit='     || coalesce((SELECT rolinherit     FROM r), false)::text
-- Member of any role (would inherit its rights, e.g. the owner role): must be 0.
UNION ALL SELECT 'app_role_memberships=' || (SELECT count(*) FROM pg_auth_members m JOIN r ON r.oid = m.member)
-- Role-level settings (ALTER ROLE ... SET): expected 0 (not reset by the setup script).
UNION ALL SELECT 'app_role_guc_settings=' || (SELECT count(*) FROM pg_db_role_setting s JOIN r ON r.oid = s.setrole)
-- Objects owned by the runtime role (tables, sequences, views, functions, schemas, databases): must be 0.
UNION ALL SELECT 'app_role_owned_objects=' || (
    (SELECT count(*) FROM pg_class     c JOIN r ON r.oid = c.relowner)
  + (SELECT count(*) FROM pg_proc      p JOIN r ON r.oid = p.proowner)
  + (SELECT count(*) FROM pg_namespace n JOIN r ON r.oid = n.nspowner)
  + (SELECT count(*) FROM pg_database  d JOIN r ON r.oid = d.datdba))
UNION ALL SELECT 'app_role_db_connect=' || CASE WHEN EXISTS (SELECT 1 FROM r)
    THEN has_database_privilege('aicos_app', current_database(), 'CONNECT')::text ELSE 'false' END
UNION ALL SELECT 'app_role_db_create=' || CASE WHEN EXISTS (SELECT 1 FROM r)
    THEN has_database_privilege('aicos_app', current_database(), 'CREATE')::text ELSE 'false' END
UNION ALL SELECT 'app_role_schema_usage=' || CASE WHEN EXISTS (SELECT 1 FROM r)
    THEN has_schema_privilege('aicos_app', 'public', 'USAGE')::text ELSE 'false' END
-- Effective CREATE on schema public (direct grant OR via PUBLIC): must be false.
UNION ALL SELECT 'app_role_schema_create=' || CASE WHEN EXISTS (SELECT 1 FROM r)
    THEN has_schema_privilege('aicos_app', 'public', 'CREATE')::text ELSE 'false' END
-- Does PUBLIC itself hold CREATE on schema public (the usual way the role would get it)? Should be false.
UNION ALL SELECT 'public_can_create_in_schema=' || coalesce((
    SELECT bool_or(a.grantee = 0 AND a.privilege_type = 'CREATE')
      FROM pg_namespace n, aclexplode(coalesce(n.nspacl, acldefault('n', n.nspowner))) a
     WHERE n.nspname = 'public'), false)::text
-- Public tables other than the ledger on which the role lacks ANY ONE of SELECT, INSERT, UPDATE, DELETE: must be 0.
UNION ALL SELECT 'app_role_tables_missing_dml=' || CASE WHEN EXISTS (SELECT 1 FROM r) THEN (
    SELECT count(*) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> '_prisma_migrations'
      AND NOT (has_table_privilege('aicos_app', c.oid, 'SELECT') AND has_table_privilege('aicos_app', c.oid, 'INSERT')
           AND has_table_privilege('aicos_app', c.oid, 'UPDATE') AND has_table_privilege('aicos_app', c.oid, 'DELETE')))::text
    ELSE 'n/a' END
-- Public tables on which the role holds TRUNCATE, REFERENCES or TRIGGER (never granted): must be 0.
UNION ALL SELECT 'app_role_tables_extra_privs=' || CASE WHEN EXISTS (SELECT 1 FROM r) THEN (
    SELECT count(*) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      AND (has_table_privilege('aicos_app', c.oid, 'TRUNCATE') OR has_table_privilege('aicos_app', c.oid, 'REFERENCES')
           OR has_table_privilege('aicos_app', c.oid, 'TRIGGER')))::text ELSE 'n/a' END
-- The migration ledger: no access at all (false). 'absent' when the table does not exist (disposable DB).
UNION ALL SELECT 'app_role_ledger_access=' || CASE
    WHEN NOT EXISTS (SELECT 1 FROM r) THEN 'n/a'
    WHEN to_regclass('public._prisma_migrations') IS NULL THEN 'absent'
    ELSE (has_table_privilege('aicos_app', to_regclass('public._prisma_migrations'), 'SELECT')
       OR has_table_privilege('aicos_app', to_regclass('public._prisma_migrations'), 'INSERT')
       OR has_table_privilege('aicos_app', to_regclass('public._prisma_migrations'), 'UPDATE')
       OR has_table_privilege('aicos_app', to_regclass('public._prisma_migrations'), 'DELETE'))::text END
-- Sequences on which the role lacks USAGE or SELECT (0), and sequences it may UPDATE, i.e. setval (0).
UNION ALL SELECT 'app_role_sequences_missing=' || CASE WHEN EXISTS (SELECT 1 FROM r) THEN (
    SELECT count(*) FROM pg_sequences q WHERE q.schemaname = 'public'
      AND NOT (has_sequence_privilege('aicos_app', format('%I.%I', q.schemaname, q.sequencename), 'USAGE')
           AND has_sequence_privilege('aicos_app', format('%I.%I', q.schemaname, q.sequencename), 'SELECT')))::text ELSE 'n/a' END
UNION ALL SELECT 'app_role_sequences_update=' || CASE WHEN EXISTS (SELECT 1 FROM r) THEN (
    SELECT count(*) FROM pg_sequences q WHERE q.schemaname = 'public'
      AND has_sequence_privilege('aicos_app', format('%I.%I', q.schemaname, q.sequencename), 'UPDATE'))::text ELSE 'n/a' END
-- Default privileges for objects the MIGRATION OWNER creates later (the role that owns the tables):
-- an entry granting the runtime role DML on tables, and USAGE+SELECT on sequences, in schema public.
UNION ALL SELECT 'app_role_default_acl_tables=' || (SELECT count(*) > 0 FROM pg_default_acl a
    WHERE a.defaclnamespace = 'public'::regnamespace AND a.defaclobjtype = 'r' AND a.defaclrole = (SELECT oid FROM owner_of_tables)
      AND (SELECT count(DISTINCT x.privilege_type) FILTER (WHERE x.privilege_type IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) = 4
                  AND count(DISTINCT x.privilege_type) = 4   -- exactly those four, nothing extra (e.g. TRUNCATE)
             FROM aclexplode(a.defaclacl) x JOIN pg_roles g ON g.oid = x.grantee WHERE g.rolname = 'aicos_app'))::text
UNION ALL SELECT 'app_role_default_acl_sequences=' || (SELECT count(*) > 0 FROM pg_default_acl a
    WHERE a.defaclnamespace = 'public'::regnamespace AND a.defaclobjtype = 'S' AND a.defaclrole = (SELECT oid FROM owner_of_tables)
      AND (SELECT count(DISTINCT x.privilege_type) FILTER (WHERE x.privilege_type IN ('USAGE', 'SELECT')) = 2
                  AND count(DISTINCT x.privilege_type) = 2   -- exactly those two, nothing extra (e.g. UPDATE)
             FROM aclexplode(a.defaclacl) x JOIN pg_roles g ON g.oid = x.grantee WHERE g.rolname = 'aicos_app'))::text
-- Row-level security overview (what the role is subject to); independent of the role.
UNION ALL SELECT 'tables_total='       || count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
UNION ALL SELECT 'tables_rls_enabled=' || count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relrowsecurity
UNION ALL SELECT 'tables_rls_forced='  || count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relforcerowsecurity
UNION ALL SELECT 'tables_without_rls=' || count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND NOT c.relrowsecurity
UNION ALL SELECT 'current_user_is_superuser=' || (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)::text;
