-- A second column for memory vectors, as wide as what the configured model returns (voyage-3: 1024 numbers). The first
-- column is vector(1536), so no vector of that model ever fitted it. Step 1 of docs/runbooks/memory-embedding-dimension.md.
--
-- Nothing is deleted or rewritten: memory items, their rows here and the old column with its index stay as they are.
-- The old column becomes nullable, because a row written from now on fills the new one only. A server of the version before
-- this file goes on as before: it names the old column alone and never reads the new one.
-- Locks: ACCESS EXCLUSIVE on memory_embeddings for a moment, catalogue only, no row is read; gives up after 3 s of waiting.
-- No index on the new column: a search reads the vectors of one company only and compares them all (packages/memory/src/search.ts).
-- Way back: deploy the earlier version; the new column may stay. Do not put NOT NULL back on the old column: newer rows are empty there.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
ALTER TABLE memory_embeddings ADD COLUMN IF NOT EXISTS embedding_v2 vector(1024);
-- No client reads the old column by name; the earlier version compares it only with a vector that never fits it.
-- squawk-ignore ban-drop-not-null
ALTER TABLE memory_embeddings ALTER COLUMN embedding DROP NOT NULL;
COMMIT;
