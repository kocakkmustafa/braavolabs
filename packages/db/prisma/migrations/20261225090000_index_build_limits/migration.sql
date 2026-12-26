-- GUV-05: time limits for the nine concurrent index builds that follow (20261225100000 to 20261225100800).
-- A SET of an earlier file holds for the rest of a `prisma migrate deploy` run, and an index file cannot carry a SET of
-- its own (packages/db/docs/indexes-2026-12.md). Without this file the nine run under the 3 s and 30 s of 20261225000200.
-- Long limits, not none: a build that takes or waits longer than this is stuck. The files after the nine set their own.
-- Changes no table and no data. On a database that already has the nine it does nothing.
SET lock_timeout = '5min';
SET statement_timeout = '15min';
