import { describe, it, expect, vi, beforeEach } from "vitest";

/** BRA-113: a failed BullMQ job reaches Sentry with ids only, never job.data. */
const handlers = vi.hoisted(() => ({} as Record<string, (...a: any[]) => void>));
const capture = vi.hoisted(() => vi.fn());
vi.mock("bullmq", () => ({
  Queue: class { constructor(public name: string) {} },
  Worker: class {
    constructor() {}
    on(ev: string, fn: (...a: any[]) => void) { handlers[ev] = fn; return this; }
  },
}));
vi.mock("../redis", () => ({ redis: {} }));
vi.mock("../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));
vi.mock("../sentry", () => ({ captureException: capture }));

beforeEach(() => capture.mockClear());

describe("createWorker: failed job -> Sentry", () => {
  it("captures the error with queue/job ids and no payload", async () => {
    const { createWorker } = await import("../queue");
    createWorker("pipeline-runs", async () => {});
    const err = new Error("boom");
    handlers.failed({ id: "j1", name: "run", attemptsMade: 3, data: { secret: "x" } }, err);
    expect(capture).toHaveBeenCalledTimes(1);
    const [e, ctx] = capture.mock.calls[0];
    expect(e).toBe(err);
    expect(ctx).toEqual({
      queue: "pipeline-runs", jobId: "j1", jobName: "run", attemptsMade: 3, source: "bullmq-failed",
    });
    expect(JSON.stringify(ctx)).not.toContain("secret");
  });

  it("still captures when the job is undefined (stalled)", async () => {
    const { createWorker } = await import("../queue");
    createWorker("q", async () => {});
    handlers.failed(undefined, new Error("stalled"));
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][1]).toMatchObject({ queue: "q", source: "bullmq-failed" });
  });

  it("does not report intermediate retry attempts, only the final one", async () => {
    const { createWorker } = await import("../queue");
    createWorker("q", async () => {});
    handlers.failed({ id: "j2", name: "run", attemptsMade: 1, opts: { attempts: 3 } }, new Error("retry"));
    expect(capture).not.toHaveBeenCalled();
    handlers.failed({ id: "j2", name: "run", attemptsMade: 3, opts: { attempts: 3 } }, new Error("final"));
    expect(capture).toHaveBeenCalledTimes(1);
  });
});
