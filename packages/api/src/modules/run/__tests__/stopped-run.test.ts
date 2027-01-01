import { beforeEach, describe, expect, it, vi } from "vitest";

const findFirst = vi.hoisted(() => vi.fn());
const hardStopped = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({ prisma: { run: { findFirst } } }));
vi.mock("../../governance/engine", () => ({ hardStopped }));
import { isFinalStop, runStop } from "../stopped-run";

const at = { tenantId: "t", runId: "r" };
const stand = { status: "FAILED" as const, completedAt: null };

describe("was this run stopped", () => {
  beforeEach(() => { findFirst.mockReset(); hardStopped.mockReset().mockResolvedValue(false); });

  it.each(["PENDING", "RUNNING", "WAITING_APPROVAL", "COMPLETED"])("%s is no stop", async (status) => {
    findFirst.mockResolvedValue({ status });
    expect(await runStop(at)).toBeNull();
    expect(findFirst.mock.calls).toEqual([[{ where: { id: "r", pipeline: { company: { tenantId: "t" } } }, select: { status: true } }]]);
    expect(hardStopped).not.toHaveBeenCalled();
  });
  it.each(["PAUSED", "CANCELLED"])("%s is one, for a repeated step too", async (status) => {
    findFirst.mockResolvedValue({ status });
    expect(await runStop(at)).toBe(status);
    expect(await runStop({ ...at, rerun: stand })).toBe(status);
  });
  it("FAILED is one only after a hard stop, and never for a repeated step", async () => {
    findFirst.mockResolvedValue({ status: "FAILED" });
    expect(await runStop(at)).toBeNull();
    hardStopped.mockResolvedValue(true);
    expect(await runStop(at)).toBe("FAILED");
    expect(hardStopped).toHaveBeenLastCalledWith("t", "r");
    expect(await runStop({ ...at, rerun: stand })).toBeNull();
  });
  it("a read that fails once is tried again; a run that cannot be read does not count as one at work", async () => {
    findFirst.mockRejectedValueOnce(new Error("down")).mockResolvedValue({ status: "RUNNING" });
    expect(await runStop(at)).toBeNull();
    findFirst.mockReset().mockRejectedValue(new Error("down"));
    expect(await runStop(at)).toBe("UNREADABLE");
    expect(findFirst).toHaveBeenCalledTimes(2);
    findFirst.mockReset().mockResolvedValue(null);
    expect(await runStop(at)).toBe("UNREADABLE");
  });
  it("only a cancelled and a hard-stopped run are over", () => {
    expect([undefined, "PAUSED", "UNREADABLE", "CANCELLED", "FAILED"].map(s => isFinalStop(s as never))).toEqual([false, false, false, true, true]);
  });
});
