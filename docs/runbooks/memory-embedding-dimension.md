# Runbook: memory embedding dimension and re-embedding plan (BRA-222)

## Problem

`memory_embeddings.embedding` is `vector(1536)` (see `packages/db/prisma/schema.prisma`).
The configured provider model (Voyage `voyage-3`) returns 1024-dimension vectors.
A mismatch is rejected with `EmbeddingDimensionError` (code `EMBEDDING_DIM_MISMATCH`) before
any SQL runs, so writes and searches fail loudly instead of storing garbage.

Without a provider key, production no longer falls back to a hash vector. `generateEmbedding`
throws `MemorySearchDisabledError` (code `MEMORY_SEARCH_DISABLED`):

- search: returns an empty result with header `X-Memory-Search-Disabled: true` and a warning log;
- write (fire-and-forget embedding) and consolidation: skipped with a warning log.

The deterministic hash embedding is available only when `NODE_ENV=test` or
`MEMORY_ALLOW_HASH_EMBEDDING=1`.

## Decision to take first

Pick one target width and keep column and model in step:

1. Keep `vector(1536)` and use a provider model that returns 1536 dimensions (no data change).
2. Move to `vector(1024)` for the current Voyage model (re-embedding plan below).

Option 2 is the reversible path described here. It needs a migration in a separate PR, released
alone (one migration per release).

## Re-embedding plan (reversible, step by step)

Each step lists its rollback. Do not start a step before the previous one is verified.

### Step 1. Add the new column and index (migration, own release)

- `ALTER TABLE memory_embeddings ADD COLUMN IF NOT EXISTS embedding_v2 vector(1024);`
  (nullable, no default, no constraint: a plain additive change).
- `CREATE INDEX IF NOT EXISTS memory_embeddings_embedding_v2_hnsw_idx ON memory_embeddings
  USING hnsw (embedding_v2 vector_cosine_ops);` (ivfflat is the alternative if build memory is
  a concern; build the index after backfill if the table is large).
- Rollback: drop the new index and column (nothing reads them yet).

### Step 2. Dual write

- Behind a flag (for example `MEMORY_EMBEDDING_DUAL_WRITE`), every new or updated memory writes
  both `embedding` (old width) and `embedding_v2` (new width).
- Rollback: turn the flag off; old column stays authoritative.

### Step 3. Background backfill

- A resumable job re-embeds existing rows into `embedding_v2`: per tenant, in id order, with a
  stored cursor (last processed id per tenant) so it can stop and continue at any point.
- Rate limited: fixed batch size and a requests-per-minute cap below the provider limit; pause
  automatically on provider errors or when search latency rises.
- Skip rows whose `embedding_v2` is already set (idempotent); log counts per tenant.
- Cost estimate: total tokens = sum of token counts of all memory contents; cost = tokens x
  provider unit price per token (take the unit price from the current provider price list at run
  time). Count tokens first with a read-only pass to get the estimate before starting.
- Rollback: stop the job; rows already filled are harmless.

### Step 4. Verify

- Coverage: no row with `embedding IS NOT NULL AND embedding_v2 IS NULL` remains.
- Recall check: run the golden queries against both columns and compare top-k overlap per tenant;
  investigate tenants below the agreed threshold.
- Rollback: not needed (read path still on the old column).

### Step 5. Switch reads by flag

- Add a read flag (for example `MEMORY_SEARCH_USE_V2`); when on, search uses `embedding_v2` and
  the query embedding of the new width. Roll out per tenant, then globally.
- Rollback: turn the flag off; reads return to the old column immediately.

### Step 6. Retire the old column (separate later release)

- Only after a verification period on the new column: stop dual write, then drop the old column
  and index in a later release that carries no other migration.
- Rollback before this step: flags. After this step the old column is gone; restore from backup
  (see `backup-restore.md`) if ever needed, which is why this step waits.

## Verification checklist

- `generateEmbedding` returns vectors whose length equals the column width in the active read path.
- Production without a key: search answers empty with the disabled header, no hash vectors stored.
- Golden recall test (`packages/memory/src/__tests__/embedding-disabled-and-recall.test.ts`) passes.
