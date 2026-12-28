-- BRA-112, row security phase 2: an ordinary role as the owner of the schema, so that FORCE (rls-force.sql) has somebody to bind.
--
-- NOT a migration: a step by hand, in the order of docs/rls-phase2.md ("The owner's connection"). A superuser passes every
-- policy, and the first role of a PostgreSQL server can never stop being one. So the tables get an owner that is an ordinary role.
--
-- Run by the superuser, in one transaction:
--   psql "<superuser connection>" -X -1 -v ON_ERROR_STOP=1 -v new_owner=aicos_owner -f packages/db/scripts/rls-owner.sql
-- Way back, the same file with the superuser's own name:                -v new_owner=aicos
--
-- It creates `aicos_owner` without a login when it is missing (the password is set by hand, never here), and hands over every
-- schema, table, view, sequence, function and type of this database that no extension owns. No row changes. Grants stay.
-- Rights for tables of later migrations (default privileges) are copied to the new owner. Running it twice changes nothing.

SET LOCAL lock_timeout = '3s';
SELECT set_config('rls_owner.name', :'new_owner', true);

DO $$
DECLARE
  target constant name := current_setting('rls_owner.name');
  before_roles oid[];
  o record;
  d record;
BEGIN
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'rls-owner: run it as the superuser, not as %', current_user;
  END IF;
  IF target NOT IN ('aicos_owner', current_user) THEN
    RAISE EXCEPTION 'rls-owner: % is neither aicos_owner nor the superuser itself', target;
  END IF;
  IF target = 'aicos_owner' THEN
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = target) THEN CREATE ROLE aicos_owner NOLOGIN; END IF;
    ALTER ROLE aicos_owner NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
    IF EXISTS (SELECT 1 FROM pg_auth_members WHERE member = 'aicos_owner'::regrole OR roleid = 'aicos_owner'::regrole) THEN
      RAISE EXCEPTION 'rls-owner: aicos_owner must not be a member of a role, and no role a member of it';
    END IF;
  END IF;
  before_roles := ARRAY[to_regrole('aicos_owner')::oid, current_user::regrole::oid];

  FOR o IN
    SELECT 1 AS step, format('ALTER SCHEMA %I OWNER TO %I', n.nspname, target) AS command
      FROM pg_namespace n WHERE n.nspname <> 'public' AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        AND n.nspowner = ANY(before_roles) AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.objid = n.oid AND x.deptype = 'e')
    UNION ALL
    -- A sequence of a column follows its table.
    SELECT 2, format('ALTER %s %I.%I OWNER TO %I', CASE c.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW'
             WHEN 'S' THEN 'SEQUENCE' WHEN 'c' THEN 'TYPE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, n.nspname, c.relname, target)
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p', 'v', 'm', 'S', 'c', 'f') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        AND c.relowner = ANY(before_roles)
        AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_class'::regclass AND x.objid = c.oid AND x.deptype IN ('e', 'a', 'i'))
    UNION ALL
    SELECT 3, format('ALTER TYPE %I.%I OWNER TO %I', n.nspname, t.typname, target)
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype IN ('e', 'd', 'r') AND n.nspname !~ '^pg_' AND n.nspname <> 'information_schema'
        AND t.typowner = ANY(before_roles) AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_type'::regclass AND x.objid = t.oid AND x.deptype = 'e')
    UNION ALL
    SELECT 4, format('ALTER ROUTINE %s OWNER TO %I', p.oid::regprocedure, target)
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND p.proowner = ANY(before_roles)
        AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_proc'::regclass AND x.objid = p.oid AND x.deptype = 'e')
    ORDER BY 1, 2
  LOOP EXECUTE o.command; END LOOP;

  IF target = 'aicos_owner' THEN
    -- What a migration needs beside its own tables.
    GRANT USAGE, CREATE ON SCHEMA public TO aicos_owner;
    EXECUTE format('GRANT CONNECT, CREATE ON DATABASE %I TO aicos_owner', current_database());
    -- Default privileges belong to the role that creates: repeat those of the superuser for the new owner.
    FOR d IN SELECT n.nspname, CASE a.defaclobjtype WHEN 'r' THEN 'TABLES' WHEN 'S' THEN 'SEQUENCES' WHEN 'f' THEN 'FUNCTIONS' WHEN 'T' THEN 'TYPES' END AS kind,
                    g.grantee::regrole AS grantee, g.privilege_type
               FROM pg_default_acl a JOIN pg_namespace n ON n.oid = a.defaclnamespace, aclexplode(a.defaclacl) g
              WHERE a.defaclrole = current_user::regrole AND g.grantee <> 0 AND g.grantee <> a.defaclrole
    LOOP
      EXECUTE format('ALTER DEFAULT PRIVILEGES FOR ROLE aicos_owner IN SCHEMA %I GRANT %s ON %s TO %s', d.nspname, d.privilege_type, d.kind, d.grantee);
    END LOOP;
  END IF;

  -- Nothing may be left behind: a function that still belongs to a superuser passes every policy.
  IF EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND c.relkind IN ('r', 'p', 'v', 'm', 'S') AND c.relowner <> target::regrole
                AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_class'::regclass AND x.objid = c.oid AND x.deptype = 'e'))
     OR EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname !~ '^pg_' AND n.nspname <> 'information_schema' AND p.proowner <> target::regrole
                AND NOT EXISTS (SELECT 1 FROM pg_depend x WHERE x.classid = 'pg_proc'::regclass AND x.objid = p.oid AND x.deptype = 'e')) THEN
    RAISE EXCEPTION 'rls-owner: something in this database belongs to a third role; nothing was changed';
  END IF;
END $$;
