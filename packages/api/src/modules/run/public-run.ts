/**
 * YENI-49: run rows leave the API without internal bookkeeping. `owner_worker_id` is host + pid of a worker process:
 * never part of a response. One helper for every endpoint that returns a run row (detail, dashboard list, pipeline detail,
 * run creation), so a new endpoint has one obvious thing to call.
 */
const INTERNAL_RUN_KEYS = ["ownerWorkerId"] as const;

export function toPublicRun<T extends object>(run: T): Omit<T, (typeof INTERNAL_RUN_KEYS)[number]> {
  const copy = { ...run } as Record<string, unknown>;
  for (const k of INTERNAL_RUN_KEYS) delete copy[k];
  return copy as Omit<T, (typeof INTERNAL_RUN_KEYS)[number]>;
}
