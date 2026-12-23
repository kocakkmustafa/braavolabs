/** BenchRun.status values + constant errorCodes (BRA-P1-05-N2). Kept in its
 * own module so the public router can import it without pulling the service
 * (the mount-smoke test mocks bench.service). */
export const BENCH_RUN_STATUS = {
  COMPLETED: "COMPLETED",
  FAILED: "FAILED",
  SKIPPED: "SKIPPED",
} as const;

export type BenchRunStatus = (typeof BENCH_RUN_STATUS)[keyof typeof BENCH_RUN_STATUS];

export const BENCH_ERROR_CODE = {
  NO_CANDIDATE_KEY: "NO_CANDIDATE_KEY",
  NO_JUDGE_KEY: "NO_JUDGE_KEY",
  RUN_ERROR: "RUN_ERROR",
  /** GOZ-10: founder spending policy 2026-12-20 — a cloud candidate or judge
   * would be paid on platform (environment) keys; refused before any call. */
  PLATFORM_SPEND_OFF: "PLATFORM_SPEND_OFF",
  /** GOZ-10: an explicit reasoning effort the exact endpoint cannot apply. */
  UNSUPPORTED_EFFORT: "UNSUPPORTED_EFFORT",
  /** GOZ-10: the run's evaluation cost passed its cap, or a call reported no usable cost. */
  COST_CAP: "COST_CAP",
} as const;

export type BenchErrorCode = (typeof BENCH_ERROR_CODE)[keyof typeof BENCH_ERROR_CODE];

/** GOZ-10: default evaluation cost cap per run (candidate + judge, USD). Only
 * local routes are admitted today, which report no paid cost. */
export const BENCH_DEFAULT_MAX_COST_USD = 0.25;
/** Upper bound accepted for an explicit cap. */
export const BENCH_MAX_COST_CAP_USD = 1;

/** GOZ-10: eval_results.suite of a customer evaluation (`bench:<slug>`). Readable only with settings:ai-config. */
export const EVALUATION_SUITE_PREFIX = "bench:";
