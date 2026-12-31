/** A run that is over has no step at work: a step row that still says RUNNING (the answer of its model may still be on its way) shows as cancelled. */
const OVER = new Set(["COMPLETED", "FAILED", "CANCELLED"]);

export function shownStepStatus(step: string, run: string | undefined): string {
  return step.toUpperCase() === "RUNNING" && OVER.has(String(run).toUpperCase()) ? "CANCELLED" : step;
}
