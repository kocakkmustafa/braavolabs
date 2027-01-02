# Runbook: width of the memory vectors (BRA-222)

## How it is

The provider model (Voyage `voyage-3`) returns 1024 numbers. They are stored in `memory_embeddings.embedding_v2`,
`vector(1024)` (migration `20261230010000_memory_embedding_v2`); `EMBEDDING_DIM` in `packages/memory/src/embedding.ts` is the
same number. The first column, `embedding`, is `vector(1536)`: no vector of that model ever fitted it. It is kept with what it
holds, but neither written nor read any more.

A vector of another width is rejected with `EmbeddingDimensionError` (code `EMBEDDING_DIM_MISMATCH`) before any SQL runs.
Whoever changes the model changes the column with it: a new column, never a cast.

## Whose key

Vectors are made only with the person's own Voyage key. They register it for one team at
`PUT /api/v1/member-provider-keys/:companyId/VOYAGE` (behind `MEMBER_PROVIDER_KEYS`, off). The server has no key for this: an
environment variable with one is not read. The key is used for:

- the words of a search this person makes;
- a memory this person saved or allowed, right after it is stored;
- a consolidation this person starts, and there only for memories whose text they wrote: saved
  or corrected. Bringing back an earlier version of somebody else does not make the text theirs.

It never pays for a run, and another member's text is never sent with it. A search compares with all vectors of the company,
whoever made them: all come from the same model. Vectors from before stay as they are.

Without a key `generateEmbedding` throws `MemorySearchDisabledError` (code `MEMORY_SEARCH_DISABLED`):

- search: answers with plain text search (`similarity` 0) and the header `X-Memory-Search-Disabled: true`;
- write (fire-and-forget embedding): skipped with a warning log; consolidation: skipped.

The deterministic hash embedding is available only when `NODE_ENV=test` or
`MEMORY_ALLOW_HASH_EMBEDDING=1`.

## Memories without a vector

They stay, and text search and the list find them as before. Vector search passes over them. There is no job that fills them all:

- a new memory gets its vector right after it is stored, when the person has a key;
- `POST /memory/consolidate`, which a person starts, fills up to 50 of their own per company and call, and asks for none twice.

## No index

`searchMemory` orders by the similarity, which compares every vector of the one company. An HNSW index over the table looks at
the nearest 40 vectors of all companies first and filters afterwards. Tried on PostgreSQL 16 with pgvector 0.6 and 20,000 vectors:
a company with about 5,000 of them got 18 results where 50 were asked for. Comparing all vectors of a company with 20,000 took 0.15 s.
If a company grows far beyond that, look at the iterative scan of pgvector 0.8 before adding an index.

## Way back

An earlier version does not know the provider `VOYAGE` in `member_provider_keys` and fails on such a row: delete those rows first.

Deploy the earlier version. It names only the old column, so the migrated table serves it, and what was stored in the new column waits
for the next update. Leave the old column nullable.

## Later: retire the old column (its own release)

After the new column was seen in use: drop `embedding` with its index `memory_embeddings_embedding_hnsw_idx`, and take the exception for
that index out of the drift check in `.github/workflows/ci.yml`. The earlier version cannot run on the table afterwards.

## Verification checklist

- `generateEmbedding` returns vectors whose length equals the column width.
- Production without a key: search answers with text results and the disabled header, no hash vectors stored.
- Golden recall test (`packages/memory/src/__tests__/embedding-disabled-and-recall.test.ts`) passes.
- `packages/api/src/__tests__/db/memory-vectors.db.test.ts` passes on a PostgreSQL with pgvector.
