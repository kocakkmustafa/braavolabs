/**
 * A cancelled run has no step at work: a step row that still says RUNNING (the answer of its model may still be on its way)
 * shows as cancelled. A failed or completed run keeps the truth of the row: a step of it can be run again, and then it works.
 */
export function shownStepStatus(step: string, run: string | undefined): string {
  return step.toUpperCase() === "RUNNING" && String(run).toUpperCase() === "CANCELLED" ? "CANCELLED" : step;
}
