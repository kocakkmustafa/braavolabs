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
