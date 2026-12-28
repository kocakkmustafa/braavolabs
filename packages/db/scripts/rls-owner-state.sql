-- BRA-112, row security phase 2: who owns the schema and what holds the owner. Reads the catalog only, no rows of any table.
--   psql "<connection>" -X -At -v ON_ERROR_STOP=1 -f packages/db/scripts/rls-owner-state.sql
-- Take it before a step and after the way back: the two must be equal. Expected values: docs/rls-phase2.md.

SELECT 'owner_of_' || CASE c.relkind WHEN 'S' THEN 'sequences' WHEN 'v' THEN 'views' WHEN 'm' THEN 'materialized_views' ELSE 'tables' END || '='
       || pg_get_userbyid(c.relowner) || ':' || count(*)
  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p', 'v', 'm', 'S')
   AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_class'::regclass AND x.objid = c.oid AND x.deptype = 'e')
 GROUP BY c.relowner, CASE c.relkind WHEN 'S' THEN 'sequences' WHEN 'v' THEN 'views' WHEN 'm' THEN 'materialized_views' ELSE 'tables' END
UNION ALL
SELECT 'owner_of_' || CASE WHEN p.prosecdef THEN 'definer_functions' ELSE 'functions' END || '=' || pg_get_userbyid(p.proowner) || ':' || count(*)
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
   AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_proc'::regclass AND x.objid = p.oid AND x.deptype = 'e')
 GROUP BY p.proowner, p.prosecdef
UNION ALL
SELECT 'tables_behind_switch=' || count(*) || ':forced=' || count(*) FILTER (WHERE c.relforcerowsecurity)
  FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace
   AND EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND strpos(p.qual, 'rls_open()') > 0)
UNION ALL
SELECT 'functions_with_full_view=' || count(*) FROM pg_proc
 WHERE pronamespace = 'public'::regnamespace AND proconfig @> ARRAY['app.system_scope=on', 'app.tenant_id=']
UNION ALL
SELECT 'aicos_owner_ordinary=' || coalesce((SELECT NOT (rolsuper OR rolbypassrls OR rolcreatedb OR rolcreaterole OR rolreplication)
       FROM pg_roles WHERE rolname = 'aicos_owner')::text, 'no such role')
UNION ALL
SELECT 'switch_for_new_connections=' || coalesce((SELECT split_part(s, '=', 2) FROM pg_db_role_setting d, unnest(d.setconfig) s
       WHERE d.setdatabase = (SELECT oid FROM pg_database WHERE datname = current_database()) AND d.setrole = 0 AND s LIKE 'app.rls\_fail\_closed=%'), 'not set')
ORDER BY 1;
