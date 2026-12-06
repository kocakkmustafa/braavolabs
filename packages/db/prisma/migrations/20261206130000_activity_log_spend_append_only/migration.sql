-- BRA-334: paid-spend rows of activity_log are append-only at the database level.
--
-- Spend row: `action` = 'tool.spend' OR `action` starts with 'tool.spend.' (reserve, result, adjust and any future kind).
--   UPDATE: refused for every role when the OLD or the NEW row is a spend row (changing a spend row, turning another row into a
--           spend row, turning a spend row into another kind, moving it to another tenant).
--   DELETE: a spend row may go only when its tenant no longer exists in the same transaction (the tenant cascade of account
--           deletion / erasure re-application). While the tenant exists: refused.
--   INSERT: free.
-- The error text is constant and carries no row content. Unexpected conditions inside the guard (tenant id NULL, tenants table
-- unreadable) REFUSE. There is deliberately no TRUNCATE trigger: the restricted app role has no TRUNCATE privilege.
--
-- Known limits: the schema owner can still bypass triggers (ALTER TABLE ... DISABLE TRIGGER, SET session_replication_role = replica);
-- full protection comes with the switch to the restricted runtime role. A restricted role can today delete ANOTHER tenant (the
-- tenants table has no row-level restriction; this predates the migration) and that tenant's spend rows go with it, because the
-- protection rests on "rows go when their tenant goes": full protection needs the tenants table restriction (BRA-359).
-- ON UPDATE CASCADE of a tenant id would be refused for a tenant that has spend rows (tenant ids are never changed).
-- If a row-level restriction is ever put on `tenants`, this function must read the tenant independently of it (SECURITY DEFINER
-- as an owner that bypasses the restriction); otherwise it would see "tenant does not exist" and allow the delete.
--
-- Locking (the real picture; the migration runs while the old API is still serving traffic):
--   SET LOCAL lock_timeout   no lock. Scope: this migration's own transaction only (Prisma runs the whole file as one script =
--                            one implicit transaction), so the limit cannot leak into the session or into later migrations.
--   CREATE OR REPLACE FUNCTION   no table lock (catalog row only).
--   CREATE OR REPLACE TRIGGER (x2)   SHARE ROW EXCLUSIVE on activity_log, held until the end of the migration transaction
--                            (milliseconds; no row is read or rewritten). It conflicts with writers (INSERT/UPDATE/DELETE) and
--                            with other schema changes, NOT with readers (SELECT).
--   Waiting: if a writer transaction is open on activity_log, the migration waits for it at most 5 s, then fails with a lock
--   timeout and rolls back completely (no half state). While it waits, new writers queue behind it (at most those 5 s); readers
--   are never blocked. A failed attempt is simply repeated (see the release note in the PR: Prisma needs the failed entry
--   resolved as rolled back before the next `migrate deploy`).
--   (The earlier DROP TRIGGER IF EXISTS form took ACCESS EXCLUSIVE and had no limit: it blocked readers too and could wait forever.)
--   Requires PostgreSQL 14+ (CREATE OR REPLACE TRIGGER); production and CI run 16.
--
-- Rollback (forward migration, or as the owner in an emergency): drop the two triggers, then the function:
--   DROP TRIGGER IF EXISTS activity_log_spend_no_update ON public.activity_log;
--   DROP TRIGGER IF EXISTS activity_log_spend_no_delete ON public.activity_log;
--   DROP FUNCTION IF EXISTS public.activity_log_spend_guard();
--
-- Idempotent: CREATE OR REPLACE FUNCTION and CREATE OR REPLACE TRIGGER. (No blank line inside a statement:
-- the migration test splits statements on blank lines.)

SET LOCAL lock_timeout = '5s';

CREATE OR REPLACE FUNCTION public.activity_log_spend_guard() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.tenant_id IS NULL THEN
      RAISE EXCEPTION 'activity_log spend rows are append-only' USING ERRCODE = 'insufficient_privilege';
    END IF;
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = OLD.tenant_id) THEN
        RETURN OLD;
      END IF;
    EXCEPTION WHEN OTHERS THEN
      NULL;
    END;
  END IF;
  RAISE EXCEPTION 'activity_log spend rows are append-only' USING ERRCODE = 'insufficient_privilege';
END
$$;

CREATE OR REPLACE TRIGGER activity_log_spend_no_update BEFORE UPDATE ON public.activity_log
  FOR EACH ROW
  WHEN (OLD.action = 'tool.spend' OR OLD.action LIKE 'tool.spend.%' OR NEW.action = 'tool.spend' OR NEW.action LIKE 'tool.spend.%')
  EXECUTE FUNCTION public.activity_log_spend_guard();

CREATE OR REPLACE TRIGGER activity_log_spend_no_delete BEFORE DELETE ON public.activity_log
  FOR EACH ROW
  WHEN (OLD.action = 'tool.spend' OR OLD.action LIKE 'tool.spend.%')
  EXECUTE FUNCTION public.activity_log_spend_guard();
