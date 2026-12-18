SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Server-owned provenance. User supplied source and metadata are never authority.
ALTER TABLE "memory_items"
  ADD COLUMN IF NOT EXISTS "edit_parent_id" TEXT,
  ADD COLUMN IF NOT EXISTS "edit_parent_at" TIMESTAMPTZ(3),
  ADD COLUMN IF NOT EXISTS "edit_proposer_id" TEXT,
  ADD CONSTRAINT "memory_edit_complete" CHECK (
    num_nonnulls(edit_parent_id, edit_parent_at, edit_proposer_id) IN (0,3)
    AND edit_parent_id IS DISTINCT FROM id
  ) NOT VALID;
COMMIT;
