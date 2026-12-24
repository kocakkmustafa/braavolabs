/** AJS-09: a run that waits for its record is parked once, and never left RUNNING without anybody working on it. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ write: vi.fn(), read: vi.fn(), paused: vi.fn(), activity: vi.fn() }));
vi.mock("../../run/write-lifecycle", () => ({ writeLifecycle: h.write }));
vi.mock("../../../lib/db", () => ({ prisma: { run: { findFirst: h.read, findMany: h.paused }, activityLog: { findFirst: h.activity } } }));
import { milestoneWaitedFor, parkForMilestone, waitingForMilestone } from "../milestone-park";
import { prisma } from "../../../lib/db";

beforeEach(() => { h.write.mockReset(); h.read.mockReset(); h.paused.mockReset(); h.activity.mockReset(); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("parkForMilestone", () => {
  it("parks a RUNNING run only", async () => {
    h.write.mockResolvedValue(true);
    expect(await parkForMilestone("r1", "t1")).toBe("PAUSED");
    expect(h.write).toHaveBeenCalledWith("r1", "t1", "PAUSED", {}, { onlyIfStatus: ["RUNNING"] });
    expect(h.read).not.toHaveBeenCalled();
  });
  it.each(["PAUSED", "CANCELLED", "FAILED", "WAITING_APPROVAL", "RUNNING"])("not moved: says that the run is %s", async (status) => {
    h.write.mockResolvedValue(false);
    h.read.mockResolvedValue({ status });
    expect(await parkForMilestone("r1", "t1")).toBe(status);
    expect(h.read.mock.calls[0]![0].where).toEqual({ id: "r1", pipeline: { company: { tenantId: "t1" } } });
  });
  it("a run that is gone is not parked", async () => {
    h.write.mockResolvedValue(false);
    h.read.mockResolvedValue(null);
    expect(await parkForMilestone("r1", "t1")).toBeNull();
  });
});

describe("waitingForMilestone", () => {
  it("switch off: nothing is read", async () => {
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "");
    expect(await waitingForMilestone(prisma, "t1", "p1")).toBeNull();
    expect(h.paused).not.toHaveBeenCalled();
  });
  it("a run that a person paused does not hold the schedule, one that waits for its record does", async () => {
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "true");
    h.paused.mockResolvedValue([{ id: "r1" }, { id: "r2" }]);
    h.activity.mockResolvedValueOnce(null).mockResolvedValueOnce({ resourceId: "r2" });
    expect(await waitingForMilestone(prisma, "t1", "p1")).toBeNull();
    expect(await waitingForMilestone(prisma, "t1", "p1")).toBe("r2");
    expect(h.paused.mock.calls[0]![0].where).toEqual({ pipelineId: "p1", tenantId: "t1", status: "PAUSED" });
    expect(h.activity.mock.calls[0]![0].where).toMatchObject({ tenantId: "t1", resourceId: { in: ["r1", "r2"] } });
  });
});

describe("milestoneWaitedFor", () => {
  const paused = { id: "r1", status: "PAUSED" };
  const missing = (details: object) => ({ action: "run.milestone_evidence_missing", details });
  it("switch off or not paused: nothing is read", async () => {
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "");
    expect(await milestoneWaitedFor(paused, "t1")).toBeNull();
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "true");
    expect(await milestoneWaitedFor({ id: "r1", status: "RUNNING" }, "t1")).toBeNull();
    expect(h.activity).not.toHaveBeenCalled();
  });
  it("names the milestone only while it is the last thing that happened to the run", async () => {
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "true");
    h.activity.mockResolvedValueOnce(missing({ parked: true, milestone: "design" })).mockResolvedValueOnce(missing({ parked: true }))
      .mockResolvedValueOnce(missing({})).mockResolvedValueOnce({ action: "run.pause", details: null }).mockResolvedValueOnce(null);
    expect(await milestoneWaitedFor(paused, "t1")).toEqual({ kind: "milestone", name: "design" });
    expect(await milestoneWaitedFor(paused, "t1")).toEqual({ kind: "milestone", name: null });
    for (let i = 0; i < 3; i++) expect(await milestoneWaitedFor(paused, "t1")).toBeNull();
    expect(h.activity.mock.calls[0]![0].where).toMatchObject({ tenantId: "t1", resource: "run", resourceId: "r1" });
  });
});
