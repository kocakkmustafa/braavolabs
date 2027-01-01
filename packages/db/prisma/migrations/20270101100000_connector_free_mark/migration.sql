-- An administrator's word that an installed connector never costs money, and the note that it did report a cost (the total of an install
-- can round a small one away). Additive: two new columns. No existing install has either, and neither has one that an older server writes.
-- A constant default rewrites no table. The tenant policy of the table covers both columns.
-- Way back, as the owner: DROP both columns. An older server never reads them.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE tenant_connectors ADD COLUMN marked_free BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN cost_reported BOOLEAN NOT NULL DEFAULT false;
COMMIT;
