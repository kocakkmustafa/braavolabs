-- BRA-174: read-only check of the restricted runtime role `aicos_app`.
-- Prints `key=value` lines only (booleans and counts; no role passwords, no data, no DSN).
-- Runs as any role that can read the catalogs (the owner is fine). Changes nothing.
--
--   psql "<connection>" -X -At -f packages/db/scripts/app-role-verify.sql
--
-- Expected values before and after the switch are in docs/app-role-cutover.md §7.
-- Every privilege test is behind a role-exists guard, so the script also runs (and reports
-- app_role_exists=false) on a database where the role has not been created yet.

WITH r AS (SELECT * FROM pg_roles WHERE rolname = 'aicos_app')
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
UNION ALL SELECT 'app_role_schema_create=' || CASE WHEN EXISTS (SELECT 1 FROM r)
    THEN has_schema_privilege('aicos_app', 'public', 'CREATE')::text ELSE 'false' END
-- Public tables other than the ledger on which the role lacks any of SELECT/INSERT/UPDATE/DELETE: must be 0.
UNION ALL SELECT 'app_role_tables_missing_dml=' || CASE WHEN EXISTS (SELECT 1 FROM r) THEN (
    SELECT count(*) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p') AND c.relname <> '_prisma_migrations'
      AND NOT has_table_privilege('aicos_app', c.oid, 'SELECT, INSERT, UPDATE, DELETE'))::text ELSE 'n/a' END
-- Same tables with TRUNCATE / REFERENCES / TRIGGER (never granted): must be 0.
UNION ALL SELECT 'app_role_tables_extra_privs=' || CASE WHEN EXISTS (SELECT 1 FROM r) THEN (
    SELECT count(*) FROM pg_class c
    WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
      AND (has_table_privilege('aicos_app', c.oid, 'TRUNCATE') OR has_table_privilege('aicos_app', c.oid, 'REFERENCES')
           OR has_table_privilege('aicos_app', c.oid, 'TRIGGER')))::text ELSE 'n/a' END
-- The migration ledger: no access at all (false). 'absent' when the table does not exist (disposable DB).
UNION ALL SELECT 'app_role_ledger_access=' || CASE
    WHEN NOT EXISTS (SELECT 1 FROM r) THEN 'n/a'
    WHEN to_regclass('public._prisma_migrations') IS NULL THEN 'absent'
    ELSE (has_table_privilege('aicos_app', 'public._prisma_migrations'::regclass, 'SELECT')
       OR has_table_privilege('aicos_app', 'public._prisma_migrations'::regclass, 'INSERT')
       OR has_table_privilege('aicos_app', 'public._prisma_migrations'::regclass, 'UPDATE')
       OR has_table_privilege('aicos_app', 'public._prisma_migrations'::regclass, 'DELETE'))::text END
-- Sequences lacking USAGE or SELECT (0), and sequences the role may UPDATE, i.e. setval (0).
UNION ALL SELECT 'app_role_sequences_missing=' || CASE WHEN EXISTS (SELECT 1 FROM r) THEN (
    SELECT count(*) FROM pg_sequences q WHERE q.schemaname = 'public'
      AND NOT has_sequence_privilege('aicos_app', format('%I.%I', q.schemaname, q.sequencename), 'USAGE, SELECT'))::text ELSE 'n/a' END
UNION ALL SELECT 'app_role_sequences_update=' || CASE WHEN EXISTS (SELECT 1 FROM r) THEN (
    SELECT count(*) FROM pg_sequences q WHERE q.schemaname = 'public'
      AND has_sequence_privilege('aicos_app', format('%I.%I', q.schemaname, q.sequencename), 'UPDATE'))::text ELSE 'n/a' END
-- Default privileges for objects the owner creates later (table entry present: true).
UNION ALL SELECT 'app_role_default_acl_tables=' || (SELECT count(*) > 0 FROM pg_default_acl a
    WHERE a.defaclnamespace = 'public'::regnamespace AND a.defaclobjtype = 'r'
      AND EXISTS (SELECT 1 FROM aclexplode(a.defaclacl) x JOIN pg_roles g ON g.oid = x.grantee WHERE g.rolname = 'aicos_app'))::text
-- Row-level security overview (what the role is subject to); independent of the role.
UNION ALL SELECT 'tables_total='       || count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r'
UNION ALL SELECT 'tables_rls_enabled=' || count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relrowsecurity
UNION ALL SELECT 'tables_rls_forced='  || count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND c.relforcerowsecurity
UNION ALL SELECT 'tables_without_rls=' || count(*) FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND c.relkind = 'r' AND NOT c.relrowsecurity
UNION ALL SELECT 'current_user_is_superuser=' || (SELECT rolsuper FROM pg_roles WHERE rolname = current_user)::text;
