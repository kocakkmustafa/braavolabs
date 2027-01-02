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

/** Can this attempt be repeated? Not in a cancelled run, which is over for good, and not beside a newer one that waits or works in a run that is going: the run goes on with that one. */
export function canRerun(step: Attempt, run: { status: string; steps: Attempt[] }): boolean {
  if (step.status !== "FAILED" && step.status !== "ROLLED_BACK") return false;
  const of = run.status.toUpperCase();
  if (ENDED.includes(of)) return of !== "CANCELLED";
  return !run.steps.some((s) => s.id !== step.id && s.stepIndex === step.stepIndex && s.name === step.name && ["PENDING", "RUNNING"].includes(s.status)
    && !(s.createdAt && step.createdAt && s.createdAt < step.createdAt));
}
