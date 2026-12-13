-- BRA-359: row-level security on `tenants`, so a tenant-bound session can only DELETE its own tenant row.
--
-- Until now `tenants` was the one tenant-keyed table deliberately left out of RLS (see the note in
-- 20260819010000_tenant_rls_extend: it needs the `id = current_tenant_id()` shape, not the tenant_id shape).
-- Without it, any session that holds DELETE on the table can remove any tenant (and, through ON DELETE
-- CASCADE, everything the tenant owns).
--
-- Policies (one per command; `current_tenant_id()` is defined in 20260616000000_tenant_rls and reads the
-- `app.tenant_id` setting, NULL when empty):
--   SELECT, INSERT, UPDATE  keep today's behaviour: allowed for every row (USING (true) / WITH CHECK (true)).
--   DELETE                  only the row whose id is the bound tenant; with no tenant bound
--                           (current_tenant_id() IS NULL) nothing can be deleted.
--
-- ENABLE only, NOT FORCE: the table owner (migrations, maintenance) stays exempt. FORCE is deliberately not
-- used because the spend guard ignores the tenant context, so under FORCE it could end up deleting another
-- tenant's spend row.
--
-- Idempotent (ENABLE is a no-op when already on; each policy is dropped if present, then created). The
-- lock timeout keeps the short ACCESS EXCLUSIVE lock from queueing behind long transactions. Nothing is
-- narrowed in the schema and no data is touched.

SET LOCAL lock_timeout = '5s';

ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenants_select ON tenants;
CREATE POLICY tenants_select ON tenants FOR SELECT USING (true);

DROP POLICY IF EXISTS tenants_insert ON tenants;
CREATE POLICY tenants_insert ON tenants FOR INSERT WITH CHECK (true);

DROP POLICY IF EXISTS tenants_update ON tenants;
CREATE POLICY tenants_update ON tenants FOR UPDATE USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS tenants_delete ON tenants;
CREATE POLICY tenants_delete ON tenants FOR DELETE
  USING (current_tenant_id() IS NOT NULL AND id = current_tenant_id());
