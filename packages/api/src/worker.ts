/**
 * Dedicated run-worker process (no HTTP server).
 *
 * Optional deployment shape: run the API with RUN_WORKER_ENABLED=false (stops
 * the API from consuming the pipeline-runs queue) and one or more of these
 * (`pnpm --filter @ai-company-os/api start:worker`) so long agent runs cannot
 * starve request handling. Size parallelism with RUN_WORKER_CONCURRENCY.
 * SIGTERM drains in-flight jobs (see closeWorkers). Scheduler reconciliation
 * stays with the API process. The API process still runs the scheduled-tick
 * and outreach workers; this process also runs a scheduled-tick worker, so the
 * pipeline-schedules queue then has two consumers — safe, because BullMQ hands
 * each job to exactly one worker and ticks are de-duplicated by claimTickSlot.
 */
// BRA-504: bind the process-wide fetch to the egress rule source (pass-through unless EGRESS_RULES_ENFORCE=true).
import { installEgressGuard } from "./lib/egress-guard";
installEgressGuard();
// Sentry + OpenTelemetry must initialise before the other imports, as in index.ts.
import { initSentry, captureException } from "./lib/sentry";
initSentry();
import { initTelemetry, shutdownTelemetry } from "./lib/telemetry";
initTelemetry();

import { logger } from "./lib/logger";
import { BlindToDatabaseError, refuseToWorkBlind } from "./lib/rls-switches";
import { logSwitchOrder } from "./lib/switch-order";
// Registers agent tools, exactly like the API entry does.
import "./modules/agent/registry";
import { startupSchedulePolicy } from "./modules/pipeline/schedule-policy";
import { runStandaloneWorker } from "./modules/pipeline/runner";
import { bootstrapWorkerPairing } from "./modules/run/execution-gate";

process.on("unhandledRejection", (reason: unknown) => {
  logger.error({ err: reason }, "Unhandled promise rejection");
  try { captureException(reason, { source: "unhandledRejection" }); } catch { /* swallow */ }
});

process.on("uncaughtException", (err: Error) => {
  logger.fatal({ err }, "Uncaught exception — exiting");
  try { captureException(err, { source: "uncaughtException" }); } catch { /* swallow */ }
  setTimeout(() => process.exit(1), 1000).unref();
});

// MOB-04 c: with EXECUTION_GRANTS on, computer-step results bind only through
// the pairing executor; configure it before taking jobs or do not start.
// BRA-112: a worker that sees no rows would end every job as if there was nothing to do; it does not start either.
refuseToWorkBlind().then(() => bootstrapWorkerPairing()).then((pairing) => {
  // After the drain: the last jobs still read through the pairing executor.
  const afterDrain = async () => {
    await pairing?.disconnect().catch(() => logger.warn("Pairing disconnect failed during shutdown"));
    await shutdownTelemetry();
  };
  try {
    runStandaloneWorker(afterDrain, startupSchedulePolicy());
  } catch (err) {
    // Same outcome as a synchronous startup throw before: log and exit 1.
    process.emit("uncaughtException", err as Error);
    return;
  }
  logger.info("Run worker process started");
  logSwitchOrder();
}, (error: unknown) => {
  // Never log the error or its message: a connection error may carry a host or user.
  logger.fatal(error instanceof BlindToDatabaseError
    ? "Run worker refused to start (the database is fail-closed, RLS_BIND_SYSTEM_SCOPE is off)"
    : "Run worker refused to start (execution grants need the pairing executor)");
  process.exitCode = 1;
  setTimeout(() => process.exit(1), 1000).unref();
});
