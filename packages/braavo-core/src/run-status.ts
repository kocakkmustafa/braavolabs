/**
 * Run.status — the single source for the pipeline run lifecycle values shared by the API,
 * the Prisma `RunStatus` enum, the daemon and every client (mobile, desktop, CLI).
 * `@ai-company-os/core` and `packages/db` mirror this list; their tests compare against
 * `vectors/relay-contract.json` (generated from this tuple), so a drifted copy fails CI.
 */
export const RUN_STATUSES = [
  "PENDING",
  "RUNNING",
  "PAUSED",
  "WAITING_APPROVAL",
  "COMPLETED",
  "FAILED",
  "CANCELLED",
] as const;
export type RunStatus = (typeof RUN_STATUSES)[number];
