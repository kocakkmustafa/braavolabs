-- BRA-474 ONY-06 durable permissions. Additive only.
-- (1) A per-tenant policy epoch that only ever increases, bumped by triggers
--     on every authority input, so scoped permissions compare a server value
--     instead of a caller-supplied policy revision.
-- (2) Inventory columns on scoped_permissions so an "always" permission stays
--     listable and verifiable after its run (and decision) is deleted.
-- (3) The decision channel and client on approvals, stamped by the decide
--     route from a verified client proof, never from the request body.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;

CREATE TABLE permission_policy_epochs (
  tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE ON UPDATE CASCADE,
  epoch BIGINT NOT NULL DEFAULT 1 CHECK (epoch > 0),
  updated_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
ALTER TABLE permission_policy_epochs ENABLE ROW LEVEL SECURITY;
-- Read only for every non-owner role. Rows are written by the two definer
-- functions below (owner, RLS not forced), never by the runtime role.
CREATE POLICY epoch_read ON permission_policy_epochs FOR SELECT USING (tenant_id = current_tenant_id());

-- Row trigger. UPDATE only: a tenant without a row has no stored permission
-- yet (the first read creates epoch 1), and no INSERT may race a cascading
-- tenant delete. Both the old and the new tenant move when a row changes tenant.
CREATE FUNCTION bump_permission_epoch() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE
  n jsonb := CASE WHEN TG_OP = 'DELETE' THEN NULL ELSE to_jsonb(NEW) END;
  o jsonb := CASE WHEN TG_OP = 'INSERT' THEN NULL ELSE to_jsonb(OLD) END;
  t text[];
BEGIN
  IF TG_TABLE_NAME = 'agents' THEN
    SELECT array_agg(c.tenant_id) INTO t FROM public.companies c
     WHERE c.id IN (n ->> 'company_id', o ->> 'company_id');
  ELSE
    t := ARRAY[n ->> 'tenant_id', o ->> 'tenant_id'];
  END IF;
  UPDATE public.permission_policy_epochs SET epoch = epoch + 1, updated_at = now()
   WHERE tenant_id = ANY(t);
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION bump_permission_epoch() FROM PUBLIC;

-- The bound tenant's epoch, created at 1 on first read, share-locked until the
-- caller's transaction ends so no bump commits between a check and its use.
-- NULL without a bound tenant (deny).
CREATE FUNCTION permission_policy_epoch() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
SET search_path = pg_catalog AS $$
DECLARE
  t text := public.current_tenant_id();
  e bigint;
BEGIN
  IF t IS NULL THEN RETURN NULL; END IF;
  INSERT INTO public.permission_policy_epochs (tenant_id)
    SELECT id FROM public.tenants WHERE id = t
  ON CONFLICT (tenant_id) DO NOTHING;
  SELECT epoch INTO e FROM public.permission_policy_epochs WHERE tenant_id = t FOR SHARE;
  RETURN e;
END;
$$;
-- EXECUTE for the runtime role is granted by packages/db/scripts/app-role-setup.sql.
REVOKE ALL ON FUNCTION permission_policy_epoch() FROM PUBLIC;

-- Every input of the authority a scoped permission was granted under.
-- A revocation is checked directly (revoked_at), so it does not bump.
CREATE TRIGGER permission_epoch AFTER UPDATE OF role, tenant_id OR DELETE ON users
  FOR EACH ROW EXECUTE FUNCTION bump_permission_epoch();
CREATE TRIGGER permission_epoch AFTER INSERT OR UPDATE OR DELETE ON company_members
  FOR EACH ROW EXECUTE FUNCTION bump_permission_epoch();
CREATE TRIGGER permission_epoch AFTER UPDATE OF status, tenant_id, team_approval_floor ON companies
  FOR EACH ROW EXECUTE FUNCTION bump_permission_epoch();
CREATE TRIGGER permission_epoch AFTER INSERT OR UPDATE OF role, autonomy, tools, company_id OR DELETE ON agents
  FOR EACH ROW EXECUTE FUNCTION bump_permission_epoch();
CREATE TRIGGER permission_epoch AFTER INSERT OR UPDATE OR DELETE ON mcp_bindings
  FOR EACH ROW EXECUTE FUNCTION bump_permission_epoch();
CREATE TRIGGER permission_epoch AFTER INSERT OR UPDATE OR DELETE ON mcp_binding_grants
  FOR EACH ROW EXECUTE FUNCTION bump_permission_epoch();
CREATE TRIGGER permission_epoch AFTER INSERT OR UPDATE OR DELETE ON mcp_preferences
  FOR EACH ROW EXECUTE FUNCTION bump_permission_epoch();

-- Nullable: legacy rows stay valid and are never restored or used as verified.
ALTER TABLE scoped_permissions
  ADD COLUMN company_id TEXT,
  ADD COLUMN agent_id TEXT,
  ADD COLUMN tool_name TEXT,
  ADD COLUMN origin TEXT CHECK (origin IS NULL OR origin ~ '^https://[^/*?#@[:space:]]+$'),
  ADD COLUMN policy_epoch BIGINT CHECK (policy_epoch IS NULL OR policy_epoch > 0),
  ADD COLUMN decided_channel TEXT CHECK (decided_channel IS NULL OR decided_channel = surface),
  ADD COLUMN client_id TEXT,
  -- NOT VALID: enforced for every new or changed row at once. Every existing
  -- row has both columns NULL (just added), so no validation pass is needed.
  ADD CONSTRAINT scoped_permissions_decided_client_check CHECK ((decided_channel IS NULL) = (client_id IS NULL)) NOT VALID;
-- The inventory reads by (tenant_id, user_id), a prefix of the existing
-- scoped_permissions_tenant_id_user_id_scope_hash_idx: no new index.

-- NOT VALID: no scan of approvals under the lock; both columns are new and NULL.
ALTER TABLE approvals
  ADD COLUMN decided_channel TEXT,
  ADD COLUMN decided_client_id TEXT,
  ADD CONSTRAINT approvals_decided_channel_check
    CHECK (decided_channel IS NULL OR decided_channel IN ('desktop','cli','phone')) NOT VALID,
  ADD CONSTRAINT approvals_decided_client_check CHECK ((decided_channel IS NULL) = (decided_client_id IS NULL)) NOT VALID;
COMMIT;
