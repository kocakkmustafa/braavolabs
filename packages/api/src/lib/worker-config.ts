// Env-driven run-worker settings. Kept apart from queue.ts (which opens Redis
// connections on import) so they are cheap to import and need no mocking.
import { logger } from "./logger";

const MAX_RUN_WORKER_CONCURRENCY = 16;

/**
 * Concurrency of the pipeline-runs worker. Default 1 (the historical, safe
 * value: one run at a time per process). Set RUN_WORKER_CONCURRENCY to let
 * several runs proceed in parallel; invalid or out-of-range values fall back
 * to 1 rather than crashing the boot path.
 */
export function resolveRunWorkerConcurrency(
  raw: string | undefined = process.env.RUN_WORKER_CONCURRENCY,
): number {
  if (raw === undefined || raw.trim() === "") return 1;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > MAX_RUN_WORKER_CONCURRENCY) {
    logger.warn(
      { value: raw, max: MAX_RUN_WORKER_CONCURRENCY },
      "Invalid RUN_WORKER_CONCURRENCY — falling back to 1",
    );
    return 1;
  }
  return n;
}

/**
 * Whether this process should consume queues itself. Default true (workers
 * run inside the API process, as before). RUN_WORKER_ENABLED=false makes the
 * process API-only so a separate worker process can own the queues.
 */
export function isWorkerEnabled(raw: string | undefined = process.env.RUN_WORKER_ENABLED): boolean {
  return !(raw !== undefined && ["false", "0", "off", "no"].includes(raw.trim().toLowerCase()));
}
