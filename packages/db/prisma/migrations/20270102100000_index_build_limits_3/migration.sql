-- KOD-07: time limits for the one concurrent index build that follows (20270102100100).
-- A SET of an earlier file holds for the rest of a `prisma migrate deploy` run, and an index file cannot carry a SET of
-- its own (packages/db/docs/indexes-2026-12.md, "Time limits of the same run").
-- Long limits, not none: a build that takes or waits longer than this is stuck. Files after it set their own.
-- Changes no table and no data. On a database that already has the index it does nothing.
SET lock_timeout = '5min';
SET statement_timeout = '15min';
