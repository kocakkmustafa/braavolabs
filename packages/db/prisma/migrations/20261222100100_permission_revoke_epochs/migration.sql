-- Schema batch 4 (ONY-06, founder decision 2026-12-22): a revoke ends the saved
-- site permissions of the person who revokes, and nobody else's. One counter per
-- user that only ever increases, moved by every first revoke of one of that
-- user's scoped permissions. Each permission carries the value it was granted
-- under; the check compares the two. The tenant-wide permission_policy_epochs
-- stays as it is and is NOT moved by a revoke.
-- Existing rows get 1, the starting value, as a constant column default (no row
-- is rewritten): they stay valid until their own user's next revoke. The insert
-- trigger stamps the value, so code that does not know the column writes a
-- correct row too, and no caller can choose it.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
CREATE TABLE permission_revoke_epochs (
  tenant_id TEXT NOT NULL,
  user_id TEXT NOT NULL,
  epoch BIGINT NOT NULL DEFAULT 1 CHECK (epoch > 0),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT permission_revoke_epochs_pkey PRIMARY KEY (tenant_id, user_id),
  CONSTRAINT permission_revoke_epochs_tenant_id_fkey FOREIGN KEY (tenant_id)
    REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT permission_revoke_epochs_user_id_fkey FOREIGN KEY (user_id)
    REFERENCES users(id) ON DELETE CASCADE ON UPDATE CASCADE
);
CREATE INDEX permission_revoke_epochs_user_id_idx ON permission_revoke_epochs(user_id);
ALTER TABLE permission_revoke_epochs ENABLE ROW LEVEL SECURITY;
-- Read only for every non-owner role, like permission_policy_epochs. Rows are
-- written by the definer functions below (owner, RLS not forced).
CREATE POLICY epoch_read ON permission_revoke_epochs FOR SELECT USING (tenant_id = current_tenant_id());

ALTER TABLE scoped_permissions ADD COLUMN revoke_epoch BIGINT NOT NULL DEFAULT 1;

-- INSERT: stamp the user's current value and share-lock it until commit, so a
-- revoke that has not committed yet orders after this grant and ends it.
-- UPDATE: the stamp never changes.
CREATE FUNCTION stamp_permission_revoke_epoch() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.revoke_epoch IS DISTINCT FROM OLD.revoke_epoch THEN RAISE EXCEPTION 'immutable permission revoke epoch'; END IF;
    RETURN NEW;
  END IF;
  INSERT INTO public.permission_revoke_epochs (tenant_id, user_id) VALUES (NEW.tenant_id, NEW.user_id)
    ON CONFLICT (tenant_id, user_id) DO NOTHING;
  SELECT epoch INTO STRICT NEW.revoke_epoch FROM public.permission_revoke_epochs
    WHERE tenant_id = NEW.tenant_id AND user_id = NEW.user_id FOR SHARE;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION stamp_permission_revoke_epoch() FROM PUBLIC;
CREATE TRIGGER permission_revoke_stamp BEFORE INSERT OR UPDATE OF revoke_epoch ON scoped_permissions
  FOR EACH ROW EXECUTE FUNCTION stamp_permission_revoke_epoch();

-- The row's user is the person whose permission is revoked. A user without a
-- counter row still had the starting value 1, so the first revoke makes it 2.
CREATE FUNCTION bump_permission_revoke_epoch() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
BEGIN
  INSERT INTO public.permission_revoke_epochs AS e (tenant_id, user_id, epoch) VALUES (OLD.tenant_id, OLD.user_id, 2)
    ON CONFLICT (tenant_id, user_id) DO UPDATE SET epoch = e.epoch + 1, updated_at = now();
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION bump_permission_revoke_epoch() FROM PUBLIC;
CREATE TRIGGER permission_revoke_epoch AFTER UPDATE OF revoked_at ON scoped_permissions
  FOR EACH ROW WHEN (OLD.revoked_at IS NULL AND NEW.revoked_at IS NOT NULL)
  EXECUTE FUNCTION bump_permission_revoke_epoch();

-- The counter of one user of the bound tenant, share-locked until the caller's
-- transaction ends. NULL (deny) without a bound tenant or for a user of another
-- tenant. Lock order for a check: the scoped_permissions row first, then this,
-- because a revoke locks the row before its trigger moves the counter. That holds
-- for one check per transaction; to check several, lock all their rows first.
-- EXECUTE for the runtime role: packages/db/scripts/app-role-setup.sql.
CREATE FUNCTION permission_revoke_epoch(actor text) RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE
  t text := public.current_tenant_id();
  e bigint;
BEGIN
  IF t IS NULL OR actor IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.permission_revoke_epochs (tenant_id, user_id)
    SELECT u.tenant_id, u.id FROM public.users u WHERE u.id = actor AND u.tenant_id = t
  ON CONFLICT (tenant_id, user_id) DO NOTHING;
  SELECT r.epoch INTO e FROM public.permission_revoke_epochs r
    JOIN public.users u ON u.id = r.user_id AND u.tenant_id = r.tenant_id
    WHERE r.tenant_id = t AND r.user_id = actor FOR SHARE OF r;
  RETURN e;
END;
$$;
REVOKE ALL ON FUNCTION permission_revoke_epoch(text) FROM PUBLIC;
COMMIT;
