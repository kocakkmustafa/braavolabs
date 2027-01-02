import { describe, expect, it } from "vitest";
import { canRerun, shownStepStatus } from "./step-status";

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

describe("an attempt that can be repeated", () => {
  const at = (id: string, status: string, more = {}) => ({ id, name: "s", stepIndex: 0, status, createdAt: `2027-01-02T10:00:0${id}.000Z`, ...more });
  const old = at("1", "ROLLED_BACK");
  it.each(["PENDING", "RUNNING"])("not beside a newer one that is %s; once the run is over that one may wait, not work", status => {
    const steps = [old, at("2", status)];
    for (const run of ["RUNNING", "PAUSED", "WAITING_APPROVAL"]) expect(canRerun(old, { status: run, steps })).toBe(false);
    for (const run of ["FAILED", "COMPLETED"]) expect(canRerun(old, { status: run, steps })).toBe(status === "PENDING");
    expect(canRerun(at("1", "FAILED"), { status: "RUNNING", steps })).toBe(false);
  });
  it.each(["RUNNING", "PAUSED", "COMPLETED", "FAILED"])("not once a newer one is done, until that one is taken back (run %s)", run => {
    for (const first of [old, at("1", "FAILED")]) {
      expect(canRerun(first, { status: run, steps: [first, at("2", "COMPLETED")] })).toBe(false);
      expect(canRerun(first, { status: run, steps: [first, at("2", "ROLLED_BACK")] })).toBe(true);
      expect(canRerun(at("2", first.status), { status: run, steps: [at("1", "COMPLETED"), at("2", first.status)] })).toBe(true);
    }
  });
  it("another step, an older attempt and one that failed do not hold it", () => {
    for (const s of [at("2", "RUNNING", { stepIndex: 1 }), at("2", "RUNNING", { name: "t" }), at("0", "PENDING"), at("2", "COMPLETED", { stepIndex: 1 }), at("2", "COMPLETED", { name: "t" }), at("2", "FAILED")]) {
      expect(canRerun(old, { status: "RUNNING", steps: [old, s] })).toBe(true);
    }
  });
  it("none in a cancelled run", () => {
    expect(canRerun(old, { status: "CANCELLED", steps: [old] })).toBe(false);
  });
  it("only one that failed or was taken back", () => {
    for (const s of ["PENDING", "RUNNING", "COMPLETED", "CANCELLED"]) expect(canRerun(at("1", s), { status: "FAILED", steps: [] })).toBe(false);
  });
});
