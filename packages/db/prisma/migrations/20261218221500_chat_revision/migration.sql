SET lock_timeout = '3s';
SET statement_timeout = '30s';
ALTER TABLE "job_messages"
  ADD COLUMN IF NOT EXISTS "revision" BIGINT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS "edited_content" TEXT;
