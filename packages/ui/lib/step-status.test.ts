import { describe, expect, it } from "vitest";
import { shownStepStatus } from "./step-status";

describe("the status a step shows", () => {
  it.each(["CANCELLED", "FAILED", "COMPLETED", "cancelled"])("no step waits once its run has ended as %s", run => {
    expect(shownStepStatus("PENDING", run)).toBe("CANCELLED");
    expect(shownStepStatus("pending", run)).toBe("CANCELLED");
  });
  it.each(["PENDING", "RUNNING", "PAUSED", "WAITING_APPROVAL", undefined])("a step waits while its run can go on (%s)", run => {
    expect(shownStepStatus("PENDING", run)).toBe("PENDING");
  });
  it("a step at work shows as cancelled only in a cancelled run", () => {
    expect(shownStepStatus("RUNNING", "CANCELLED")).toBe("CANCELLED");
    for (const run of ["FAILED", "COMPLETED", "RUNNING"]) expect(shownStepStatus("RUNNING", run)).toBe("RUNNING");
  });
  it.each(["COMPLETED", "FAILED", "ROLLED_BACK"])("a step that is over keeps its own word (%s)", step => {
    for (const run of ["CANCELLED", "FAILED", "COMPLETED", "RUNNING"]) expect(shownStepStatus(step, run)).toBe(step);
  });
});
