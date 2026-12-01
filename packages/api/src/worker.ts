/**
 * Dedicated run-worker process (no HTTP server).
 *
 * Optional deployment shape: run the API with RUN_WORKER_ENABLED=false and one
 * or more of these (`pnpm --filter @ai-company-os/api start:worker`) so long
 * agent runs cannot starve request handling. Size parallelism with
 * RUN_WORKER_CONCURRENCY. SIGTERM drains in-flight jobs (see closeWorkers).
 * Scheduler reconciliation stays with the API process.
 */
import { logger } from "./lib/logger";
// Registers agent tools, exactly like the API entry does.
import "./modules/agent/registry";
import { runStandaloneWorker } from "./modules/pipeline/runner";

runStandaloneWorker();
logger.info("Run worker process started");
