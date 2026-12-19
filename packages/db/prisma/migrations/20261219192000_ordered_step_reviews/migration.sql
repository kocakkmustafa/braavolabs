-- Review evidence only. Never an executable approval.
CREATE TABLE "ordered_step_reviews" (
  "tenant_id" TEXT NOT NULL,
  "run_id" TEXT NOT NULL REFERENCES "runs"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "step_index" INTEGER NOT NULL CHECK ("step_index" >= 0),
  "plan_version" INTEGER NOT NULL,
  "action_hash" TEXT NOT NULL,
  "company_id" TEXT NOT NULL,
  "owner_id" TEXT NOT NULL,
  "memberships" TEXT[] NOT NULL,
  "challenge" TEXT NOT NULL UNIQUE,
  "position" INTEGER NOT NULL DEFAULT 0,
  "closed" BOOLEAN NOT NULL DEFAULT false,
  "decisions" JSONB NOT NULL DEFAULT '[]',
  PRIMARY KEY ("tenant_id","run_id","step_index")
);
CREATE INDEX "ordered_step_reviews_run_id_idx" ON "ordered_step_reviews"("run_id");
ALTER TABLE ordered_step_reviews ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_rls ON ordered_step_reviews
  USING (tenant_id = current_tenant_id())
  WITH CHECK (tenant_id = current_tenant_id());
