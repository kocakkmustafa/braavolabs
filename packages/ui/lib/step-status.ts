const ENDED = ["CANCELLED", "FAILED", "COMPLETED"];

/**
 * A run that has ended has no step that waits: a step row that still says PENDING shows as cancelled. A cancelled run has no step at
 * work either: one that still says RUNNING (the answer of its model may still be on its way) shows as cancelled too. In a failed or
 * completed run a step can be run again, and then it works: there RUNNING keeps the truth of the row.
 */
export function shownStepStatus(step: string, run: string | undefined): string {
  const of = step.toUpperCase(), ended = String(run).toUpperCase();
  return (of === "PENDING" && ENDED.includes(ended)) || (of === "RUNNING" && ended === "CANCELLED") ? "CANCELLED" : step;
}

type Attempt = { id: string; name: string; stepIndex: number; status: string; createdAt?: string | null };

/**
 * Can this attempt be repeated? The same rule as the server (api `modules/run/router.ts`, steps/:id/rerun): not in a cancelled run, which is
 * over for good; not once a newer attempt of the step is done; not beside a newer one that works, nor one that waits in a run that is going.
 */
export function canRerun(step: Attempt, run: { status: string; steps: Attempt[] }): boolean {
  const of = run.status.toUpperCase();
  if ((step.status !== "FAILED" && step.status !== "ROLLED_BACK") || of === "CANCELLED") return false;
  const holds = ENDED.includes(of) ? ["COMPLETED", "RUNNING"] : ["COMPLETED", "PENDING", "RUNNING"];
  return !run.steps.some((s) => s.id !== step.id && s.stepIndex === step.stepIndex && s.name === step.name && holds.includes(s.status)
    && !(s.createdAt && step.createdAt && s.createdAt <= step.createdAt));
}
