-- BRA-174: create / harden the restricted runtime role `aicos_app` (OWNER-RUN, idempotent).
--
-- Run ONLY as the schema owner (the role that runs `prisma migrate deploy`, `aicos` in
-- production), never as the runtime role. It carries NO secret: the role is left NOLOGIN.
-- The login password is set out of band by the founder (see packages/db/docs/app-role-cutover.md):
--
--   psql "<owner connection>" -v ON_ERROR_STOP=1 -f packages/db/scripts/app-role-setup.sql
--   \password aicos_app            -- interactive prompt; never a shell argument, log or file
--   ALTER ROLE aicos_app LOGIN;    -- only after the password is set
--
-- Rollback of the LOGIN step (keeps the role, grants and data):  ALTER ROLE aicos_app NOLOGIN;
-- Nothing here drops a table, role or row. It does not touch row-level security; the policies
-- come from the RLS migrations. Re-running gives the same end state. It does REVOKE what the
-- runtime role must not hold (memberships in other roles, TRUNCATE/REFERENCES/TRIGGER, sequence
-- UPDATE, CREATE); app-role-verify.sql reports anything that remains (a membership granted by
-- another grantor cannot be revoked by the owner on PostgreSQL 16 and later, and shows up as
-- app_role_memberships > 0).
--
-- The grants mirror the `rls_phase2_fail_closed_switch` migration of PR #281 (not yet on main; it
-- does the same for a database where it has been applied), so running both in either order is harmless.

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

-- The role must be a member of no other role (it would inherit that role's rights, e.g. the
-- owner's). Existing memberships are removed.
DO $$
DECLARE
  m record;
BEGIN
  FOR m IN SELECT g.rolname AS grp FROM pg_auth_members am
             JOIN pg_roles g ON g.oid = am.roleid
             JOIN pg_roles r ON r.oid = am.member AND r.rolname = 'aicos_app'
  LOOP
    EXECUTE format('REVOKE %I FROM aicos_app', m.grp);
  END LOOP;
END $$;

-- Data-plane DML only. Anything beyond it that was granted earlier is withdrawn:
-- no TRUNCATE, REFERENCES or TRIGGER; sequences: nextval/currval, no setval (UPDATE).
REVOKE TRUNCATE, REFERENCES, TRIGGER ON ALL TABLES IN SCHEMA public FROM aicos_app;
REVOKE UPDATE ON ALL SEQUENCES IN SCHEMA public FROM aicos_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO aicos_app;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO aicos_app;

-- Tables and sequences created by later migrations (run by this owner) are covered.
-- (Default privileges are per creating role: this runs as the owner, which the guard above
-- requires to own every public table.)
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE TRUNCATE, REFERENCES, TRIGGER ON TABLES FROM aicos_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE UPDATE ON SEQUENCES FROM aicos_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO aicos_app;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO aicos_app;

-- Not done here on purpose: CREATE on schema public may also reach the role through PUBLIC
-- (a database created before PostgreSQL 15 keeps that default). The check is
-- `app_role_schema_create` in app-role-verify.sql; the hardening statement is
-- `REVOKE CREATE ON SCHEMA public FROM PUBLIC` and, as it affects every role, it is run by the
-- founder-gated operator after recording the privilege snapshot (docs/security/tenant-rls-stage2-runbook.md).
-- Role-level settings (ALTER ROLE ... SET) are not reset either; `app_role_guc_settings` reports them.

-- The migration ledger belongs to the owner: the runtime role cannot read or write it.
DO $$
BEGIN
  IF to_regclass('public._prisma_migrations') IS NOT NULL THEN
    REVOKE ALL ON TABLE public._prisma_migrations FROM aicos_app;
  END IF;
END $$;

-- ONY-06: the runtime role reads its tenant's permission policy epoch only through the definer
-- (the table has a SELECT-only policy; writes are trigger-only).
DO $$
BEGIN
  IF to_regprocedure('public.permission_policy_epoch()') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.permission_policy_epoch() TO aicos_app;
  END IF;
END $$;

-- Schema batch 4 (ONY-06): the bound tenant's per-user revoke counter. The table has a
-- SELECT-only policy; only the revoke trigger moves a counter.
DO $$
BEGIN
  IF to_regprocedure('public.permission_revoke_epoch(text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.permission_revoke_epoch(text) TO aicos_app;
  END IF;
END $$;

-- Schema batch (EKP-08): the runtime role reads a reviewer's live signing key only through the
-- pinned read definer (it cannot read pairing_sessions or pairing_intents itself).
DO $$
BEGIN
  IF to_regprocedure('public.lock_ordered_review_signer(text,text,text,text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.lock_ordered_review_signer(text,text,text,text) TO aicos_app;
  END IF;
END $$;

-- Schema batch 2 (KOD-09): the runtime role writes coding completion attestations only through
-- the two definers. The table keeps the blanket DML grant above (app-role-verify expects it on
-- every table); its guard trigger refuses every write whose current_user is not the table owner.
DO $$
BEGIN
  IF to_regprocedure('public.attest_coding_completion(text,text,text,text,uuid,text,text,text,text,integer)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.attest_coding_completion(text,text,text,text,uuid,text,text,text,text,integer) TO aicos_app;
  END IF;
  IF to_regprocedure('public.consume_coding_completion(text,text,text,text,text,uuid,text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.consume_coding_completion(text,text,text,text,text,uuid,text) TO aicos_app;
  END IF;
END $$;

-- Schema batch 3 (ENT-03): the runtime role issues, spends and clears skill install approvals only
-- through the definers. The table keeps the blanket DML grant above (app-role-verify
-- expects it on every table); its guard trigger refuses every write whose current_user is not
-- the table owner.
DO $$
BEGIN
  IF to_regprocedure('public.issue_skill_install_approval(text,text,text,text,text,text,text,text,integer)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.issue_skill_install_approval(text,text,text,text,text,text,text,text,integer) TO aicos_app;
  END IF;
  IF to_regprocedure('public.consume_skill_install_approval(text,text,text,text)') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.consume_skill_install_approval(text,text,text,text) TO aicos_app;
  END IF;
  -- Retention: the only way a row goes, 30 days after its expiry; it takes no argument.
  IF to_regprocedure('public.delete_expired_skill_install_approvals()') IS NOT NULL THEN
    GRANT EXECUTE ON FUNCTION public.delete_expired_skill_install_approvals() TO aicos_app;
  END IF;
END $$;
