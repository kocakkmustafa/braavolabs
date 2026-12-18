SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE "memory_items" VALIDATE CONSTRAINT "memory_edit_complete";
COMMIT;
