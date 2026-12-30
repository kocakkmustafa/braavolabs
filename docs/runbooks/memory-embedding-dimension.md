# Runbook: width of the memory vectors (BRA-222)

## How it is

The provider model (Voyage `voyage-3`) returns 1024 numbers. They are stored in `memory_embeddings.embedding_v2`,
`vector(1024)` (migration `20261230010000_memory_embedding_v2`); `EMBEDDING_DIM` in `packages/memory/src/embedding.ts` is the
same number. The first column, `embedding`, is `vector(1536)`: no vector of that model ever fitted it. It is kept with what it
holds, but neither written nor read any more.

A vector of another width is rejected with `EmbeddingDimensionError` (code `EMBEDDING_DIM_MISMATCH`) before any SQL runs.
Whoever changes the model changes the column with it: a new column, never a cast.

Without a provider key `generateEmbedding` throws `MemorySearchDisabledError` (code `MEMORY_SEARCH_DISABLED`):

- search: returns an empty result with header `X-Memory-Search-Disabled: true` and a warning log;
- write (fire-and-forget embedding) and consolidation: skipped with a warning log.

The deterministic hash embedding is available only when `NODE_ENV=test` or
`MEMORY_ALLOW_HASH_EMBEDDING=1`.

## Memories without a vector

They stay, and text search and the list find them as before. Vector search passes over them. There is no job that fills them all:

- a new memory gets its vector right after it is stored;
- `POST /memory/consolidate`, which a person starts, fills up to 50 per company and call, and asks for none twice.

The key is the server's (`VOYAGE_API_KEY`), so these calls are billed to whoever runs the server, not to a customer's own provider key.

## No index

`searchMemory` orders by the similarity, which compares every vector of the one company. An HNSW index over the table looks at
the nearest 40 vectors of all companies first and filters afterwards. Tried on PostgreSQL 16 with pgvector 0.6 and 20,000 vectors:
a company with about 5,000 of them got 18 results where 50 were asked for. Comparing all vectors of a company with 20,000 took 0.15 s.
If a company grows far beyond that, look at the iterative scan of pgvector 0.8 before adding an index.

## Way back

Deploy the earlier version. It names only the old column, so the migrated table serves it, and what was stored in the new column waits
for the next update. Leave the old column nullable.

## Later: retire the old column (its own release)

After the new column was seen in use: drop `embedding` with its index `memory_embeddings_embedding_hnsw_idx`, and take the exception for
that index out of the drift check in `.github/workflows/ci.yml`. The earlier version cannot run on the table afterwards.

## Verification checklist

- `generateEmbedding` returns vectors whose length equals the column width.
- Production without a key: search answers empty with the disabled header, no hash vectors stored.
- Golden recall test (`packages/memory/src/__tests__/embedding-disabled-and-recall.test.ts`) passes.
- `packages/api/src/__tests__/db/memory-vectors.db.test.ts` passes on a PostgreSQL with pgvector.
