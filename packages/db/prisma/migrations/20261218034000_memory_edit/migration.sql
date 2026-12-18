-- Server-owned provenance. User supplied source and metadata are never authority.
ALTER TABLE "memory_items"
  ADD COLUMN "edit_parent_id" TEXT,
  ADD COLUMN "edit_parent_at" TIMESTAMP(3),
  ADD COLUMN "edit_proposer_id" TEXT,
  ADD CONSTRAINT "memory_edit_complete" CHECK (
    num_nonnulls(edit_parent_id, edit_parent_at, edit_proposer_id) IN (0,3)
    AND edit_parent_id IS DISTINCT FROM id
  );

-- Older candidates and decided proposals do not reserve a slot.
CREATE UNIQUE INDEX "memory_pending_replacement"
  ON "memory_items" ("company_id", "edit_parent_id")
  WHERE "edit_parent_id" IS NOT NULL AND "status" = 'CANDIDATE';
