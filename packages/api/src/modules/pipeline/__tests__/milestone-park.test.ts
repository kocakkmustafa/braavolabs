/** AJS-09: a run that waits for its record is parked once, and never left RUNNING without anybody working on it. */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({ write: vi.fn(), read: vi.fn() }));
vi.mock("../../run/write-lifecycle", () => ({ writeLifecycle: h.write }));
vi.mock("../../../lib/db", () => ({ prisma: { run: { findFirst: h.read } } }));
import { parkForMilestone } from "../milestone-park";

beforeEach(() => { h.write.mockReset(); h.read.mockReset(); });

describe("parkForMilestone", () => {
  it("parks a RUNNING run only", async () => {
    h.write.mockResolvedValue(true);
    expect(await parkForMilestone("r1", "t1")).toBe(true);
    expect(h.write).toHaveBeenCalledWith("r1", "t1", "PAUSED", {}, { onlyIfStatus: ["RUNNING"] });
    expect(h.read).not.toHaveBeenCalled();
  });
  it.each([["PAUSED", true], ["CANCELLED", true], ["FAILED", true], ["RUNNING", false]])("not moved, now %s: %s", async (status, parked) => {
    h.write.mockResolvedValue(false);
    h.read.mockResolvedValue({ status });
    expect(await parkForMilestone("r1", "t1")).toBe(parked);
    expect(h.read.mock.calls[0]![0].where).toEqual({ id: "r1", pipeline: { company: { tenantId: "t1" } } });
  });
  it("a run that is gone is not parked", async () => {
    h.write.mockResolvedValue(false);
    h.read.mockResolvedValue(null);
    expect(await parkForMilestone("r1", "t1")).toBe(false);
  });
});
