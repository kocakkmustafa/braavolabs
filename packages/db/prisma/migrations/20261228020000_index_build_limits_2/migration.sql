-- GUV-05: time limits for the three concurrent index builds that follow (20261228020100 to 20261228020300).
-- A SET of an earlier file holds for the rest of a `prisma migrate deploy` run, and an index file cannot carry a SET of
-- its own (packages/db/docs/indexes-2026-12.md, "Time limits of the same run").
-- Long limits, not none: a build that takes or waits longer than this is stuck. The files after the three set their own.
-- Changes no table and no data. On a database that already has the three it does nothing.
SET lock_timeout = '5min';
SET statement_timeout = '15min';
