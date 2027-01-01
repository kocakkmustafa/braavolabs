-- An administrator's word that an installed connector never costs money. Additive: one new column. No existing install is marked, and
-- neither is one that an older server writes. A constant default rewrites no table. The tenant policy of the table covers the column.
-- Way back, as the owner: DROP the column. An older server never reads it.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE tenant_connectors ADD COLUMN marked_free BOOLEAN NOT NULL DEFAULT false;
COMMIT;
