/**
 * May this step work now? One answer for the turn boundary, the tool journal and the mark of an outside action.
 *
 * A worker's step works while its run is RUNNING. A step a person asked to repeat (`POST /runs/steps/:id/rerun`) works on a run that
 * is over, and that run stays over: nothing here writes its status, so no other reader takes it for a live one. Such a step works
 * only while the run stands exactly as the person found it. A run that was cancelled, paused, started again, or started again and
 * ended since is no longer that run, and the repeated step stops.
 *
 * Only the rerun route makes a stand, from the run it read before it admitted the rerun. No body, tool or model can name one. Without
 * a stand (a worker, or a rerun on a run that is not over) only RUNNING counts.
 *
 * The model ledger (PROVIDER_SPEND_CAP) asks here too. Its table cannot know the stand: for a run that is over it takes a reservation
 * only from an attempt whose row carries `rerun_claim` equal to its `started_at` (guard_spend_hold); the executor writes that mark.
 */
export type RerunStand = Readonly<{ status: "FAILED" | "COMPLETED"; completedAt: Date | null }>;

type RunNow = { status: string; completedAt?: Date | null };

export function rerunStand(run: { status: string; completedAt: Date | null }): RerunStand | undefined {
  return run.status === "FAILED" || run.status === "COMPLETED" ? { status: run.status, completedAt: run.completedAt } : undefined;
}

/** For a run that was just read. */
export function mayWork(stand: RerunStand | undefined, run: RunNow | null | undefined): boolean {
  if (!run) return false;
  if (!stand) return run.status === "RUNNING";
  return run.status === stand.status && (run.completedAt?.getTime() ?? null) === (stand.completedAt?.getTime() ?? null);
}
