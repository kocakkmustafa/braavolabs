/** ENT-03 retention: the daily job runs only with its own switch, once at the start and then once a day. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { call, logger } = vi.hoisted(() => ({
  call: vi.fn<() => Promise<{ deleted: number }[]>>(),
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../../lib/db", () => ({ tenantTx: (fn: (tx: unknown) => unknown) => fn({ $queryRaw: call }) }));
vi.mock("../../../lib/logger", () => ({ logger }));

import { APPROVAL_CLEANUP_BATCH, deleteExpiredApprovals, initApprovalCleanup, stopApprovalCleanup } from "../approval-cleanup";

const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  vi.useFakeTimers();
  call.mockReset().mockResolvedValue([{ deleted: 0 }]);
  vi.clearAllMocks();
});
afterEach(() => {
  stopApprovalCleanup();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("skill install approval cleanup", () => {
  it.each([undefined, "", "false", "1", "TRUE"])("does nothing while the switch is %s", async (value) => {
    vi.stubEnv("SKILL_INSTALL_APPROVAL_CLEANUP", value);
    vi.stubEnv("SKILL_INSTALL_AUTHORITY", "true");
    initApprovalCleanup();
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(call).not.toHaveBeenCalled();
  });

  it("runs at the start and once a day, with one timer, until it is stopped", async () => {
    vi.stubEnv("SKILL_INSTALL_APPROVAL_CLEANUP", "true");
    initApprovalCleanup();
    initApprovalCleanup();
    await vi.advanceTimersByTimeAsync(DAY - 1);
    expect(call).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(call).toHaveBeenCalledTimes(2);
    stopApprovalCleanup();
    await vi.advanceTimersByTimeAsync(3 * DAY);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("does not start a second run beside one that is still going", async () => {
    vi.stubEnv("SKILL_INSTALL_APPROVAL_CLEANUP", "true");
    let finish = (_: { deleted: number }[]) => {};
    call.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    initApprovalCleanup();
    await vi.advanceTimersByTimeAsync(2 * DAY);
    expect(call).toHaveBeenCalledTimes(1);
    finish([{ deleted: 0 }]);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("goes on until a batch is not full and returns the sum", async () => {
    call.mockResolvedValueOnce([{ deleted: APPROVAL_CLEANUP_BATCH }]).mockResolvedValueOnce([{ deleted: 7 }]);
    expect(await deleteExpiredApprovals()).toBe(APPROVAL_CLEANUP_BATCH + 7);
    expect(call).toHaveBeenCalledTimes(2);
  });

  it("logs a failure and tries again the next day", async () => {
    vi.stubEnv("SKILL_INSTALL_APPROVAL_CLEANUP", "true");
    call.mockRejectedValueOnce(new Error("no database"));
    initApprovalCleanup();
    await vi.advanceTimersByTimeAsync(0);
    expect(logger.error).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DAY);
    expect(call).toHaveBeenCalledTimes(2);
    expect(logger.error).toHaveBeenCalledTimes(1);
  });
});
