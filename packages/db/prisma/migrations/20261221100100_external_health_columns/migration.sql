-- Schema batch 2 (OTO-01 requests 2 and 3). Additive, nullable, no rewrite.
-- late_after_sec: per-connection display threshold for automation health (null =
-- server default). It is NOT a control configuration: the ENT-10 trigger
-- (20261221000200) compares an explicit column tuple that does not include it,
-- so it never moves config_version.
-- finished_observed_at: server clock when the poller first saw finished_at set;
-- written by the poller, never by the provider.
SET lock_timeout = '3s';
SET statement_timeout = '30s';
BEGIN;
-- Bounded 300..2592000, Prisma Int like poll_interval_sec.
-- squawk-ignore prefer-bigint-over-int
ALTER TABLE "external_connections" ADD COLUMN "late_after_sec" INTEGER NULL
  CONSTRAINT "external_connections_late_after_sec_check"
  CHECK ("late_after_sec" IS NULL OR "late_after_sec" BETWEEN 300 AND 2592000);
-- Same type as finished_at, which it is compared with.
-- squawk-ignore prefer-timestamp-tz
ALTER TABLE "external_runs" ADD COLUMN "finished_observed_at" TIMESTAMP(3) NULL;
COMMIT;
