-- BRA-174: create / harden the restricted runtime role `aicos_app` (OWNER-RUN, idempotent).
--
-- Run ONLY as the schema owner (the role that runs `prisma migrate deploy`, `aicos` in
-- production), never as the runtime role. It carries NO secret: the role is left NOLOGIN.
-- The login password is set out of band by the founder (see docs/app-role-cutover.md):
--
--   psql "<owner connection>" -v ON_ERROR_STOP=1 -f packages/db/scripts/app-role-setup.sql
--   \password aicos_app            -- interactive prompt; never a shell argument, log or file
--   ALTER ROLE aicos_app LOGIN;    -- only after the password is set
--
-- Rollback of the LOGIN step (keeps the role, grants and data):  ALTER ROLE aicos_app NOLOGIN;
-- Nothing here drops or deletes anything. It does not touch row-level security; the policies
-- come from the RLS migrations. Re-running is a no-op apart from re-asserting the grants.
--
-- The grants mirror the `rls_phase2_fail_closed_switch` migration (which does the same for a
-- database where it has been applied), so running both in either order is harmless.

\set ON_ERROR_STOP on

DO $$
DECLARE
  not_owned integer;
BEGIN
  -- Default privileges below apply to objects created by THIS role, so it must be the owner
  -- of the tables. Refuse to run as anyone else.
  SELECT count(*) INTO not_owned
  FROM pg_class c
  WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r', 'p')
    AND c.relowner <> (SELECT oid FROM pg_roles WHERE rolname = current_user);
  IF not_owned > 0 THEN
    RAISE EXCEPTION 'app-role-setup: % public table(s) are not owned by %; run as the migration owner', not_owned, current_user;
  END IF;
  IF current_user = 'aicos_app' THEN
    RAISE EXCEPTION 'app-role-setup: must not run as aicos_app';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'aicos_app') THEN
    CREATE ROLE aicos_app NOLOGIN;
  END IF;
END $$;

-- Attributes are asserted every run (also corrects a role created some other way).
-- NOINHERIT + no membership in the owner role: the runtime role must never inherit ownership.
ALTER ROLE aicos_app NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;

DO $$
BEGIN
  EXECUTE format('GRANT CONNECT ON DATABASE %I TO aicos_app', current_database());
  EXECUTE format('REVOKE CREATE ON DATABASE %I FROM aicos_app', current_database());
END $$;

GRANT USAGE ON SCHEMA public TO aicos_app;
REVOKE CREATE ON SCHEMA public FROM aicos_app;

-- Data-plane DML only. No TRUNCATE, REFERENCES or TRIGGER; sequences: nextval/currval, no setval.
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aicos_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aicos_app;

-- Tables and sequences created by later migrations (run by this owner) are covered.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aicos_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO aicos_app;

-- The migration ledger belongs to the owner: the runtime role cannot read or write it.
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._prisma_migrations FROM aicos_app;
  END IF;
END $$;
