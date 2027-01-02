-- A member may register a key for memory vectors. Additive: no row changes, nothing uses the value inside this migration.
-- Way back: delete the rows of this provider from member_provider_keys before an earlier version runs; the value itself stays.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
ALTER TYPE "AIProvider" ADD VALUE IF NOT EXISTS 'VOYAGE' AFTER 'ZHIPU';
