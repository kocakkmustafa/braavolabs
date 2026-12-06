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
-- full protection comes with the switch to the restricted runtime role.
-- ON UPDATE CASCADE of a tenant id would be refused for a tenant that has spend rows (tenant ids are never changed).
--
-- Locking: CREATE TRIGGER takes a short SHARE ROW EXCLUSIVE lock on activity_log; no row is read or rewritten.
--
-- Rollback (forward migration, or as the owner in an emergency): drop the two triggers, then the function:
--   DROP TRIGGER IF EXISTS activity_log_spend_no_update ON public.activity_log;
--   DROP TRIGGER IF EXISTS activity_log_spend_no_delete ON public.activity_log;
--   DROP FUNCTION IF EXISTS public.activity_log_spend_guard();
--
-- Idempotent: CREATE OR REPLACE FUNCTION, DROP TRIGGER IF EXISTS + CREATE TRIGGER. (No blank line inside a statement:
-- the migration test splits statements on blank lines.)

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

DROP TRIGGER IF EXISTS activity_log_spend_no_update ON public.activity_log;

CREATE TRIGGER activity_log_spend_no_update BEFORE UPDATE ON public.activity_log
  FOR EACH ROW
  WHEN (OLD.action = 'tool.spend' OR OLD.action LIKE 'tool.spend.%' OR NEW.action = 'tool.spend' OR NEW.action LIKE 'tool.spend.%')
  EXECUTE FUNCTION public.activity_log_spend_guard();

DROP TRIGGER IF EXISTS activity_log_spend_no_delete ON public.activity_log;

CREATE TRIGGER activity_log_spend_no_delete BEFORE DELETE ON public.activity_log
  FOR EACH ROW
  WHEN (OLD.action = 'tool.spend' OR OLD.action LIKE 'tool.spend.%')
  EXECUTE FUNCTION public.activity_log_spend_guard();
