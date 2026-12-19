SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- These are bounded ordinals, matching RunStep and Run Int fields.
CREATE TABLE "ordered_step_reviews" (
  "tenant_id" TEXT NOT NULL,
  "run_id" TEXT NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  -- squawk-ignore prefer-bigint-over-int
  "step_index" INTEGER NOT NULL CHECK ("step_index" >= 0),
  -- squawk-ignore prefer-bigint-over-int
  "plan_version" INTEGER NOT NULL,
  "action_hash" TEXT NOT NULL,
  "company_id" TEXT NOT NULL,
  "owner_id" TEXT NOT NULL,
  "memberships" TEXT[] NOT NULL,
  "challenge" TEXT NOT NULL UNIQUE,
  -- squawk-ignore prefer-bigint-over-int
  "position" INTEGER NOT NULL DEFAULT 0,
  "closed" BOOLEAN NOT NULL DEFAULT false,
  "decisions" JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY ("tenant_id","run_id","step_index")
);
-- New, empty table in the same transaction. No concurrent readers.
CREATE INDEX "ordered_step_reviews_run_id_idx" ON "ordered_step_reviews"("run_id");
ALTER TABLE ordered_step_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON ordered_step_reviews
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
COMMIT;
