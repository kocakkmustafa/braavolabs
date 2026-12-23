/** EK1-04: the sweep runs only while the conversation flags are ON. */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../config/env", () => ({ env: {} }));
vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { initConversationSweep, stopConversationSweep } from "../conversation-sweep";

afterEach(() => {
  stopConversationSweep();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("initConversationSweep", () => {
  it("starts no timer while either flag is OFF", () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    vi.stubEnv("RUN_RECEIPT_USAGE", "false");
    vi.stubEnv("WORK_SESSIONS", "true");
    initConversationSweep();
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    vi.stubEnv("WORK_SESSIONS", "false");
    initConversationSweep();
    expect(timers).not.toHaveBeenCalled();
  });

  it("starts one hourly timer with both flags ON", () => {
    const timers = vi.spyOn(globalThis, "setInterval");
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    vi.stubEnv("WORK_SESSIONS", "true");
    initConversationSweep();
    initConversationSweep();
    expect(timers).toHaveBeenCalledTimes(1);
    expect(timers.mock.calls[0][1]).toBe(60 * 60 * 1000);
  });
});
