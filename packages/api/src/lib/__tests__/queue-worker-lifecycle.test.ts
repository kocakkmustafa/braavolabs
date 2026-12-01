import { describe, it, expect, vi, beforeEach } from "vitest";

/**
 * BRA-117 — run worker concurrency is configurable (default 1) and workers can
 * be drained on shutdown. Unit level: bullmq is mocked; the real-Redis
 * behavior is covered by queue-worker-concurrency.redis.test.ts.
 */
const h = vi.hoisted(() => ({
  ctor: vi.fn(),
  closes: [] as Array<{ force: boolean | undefined; resolve: () => void }>,
  closeImpl: null as null | ((force?: boolean) => Promise<void>),
}));
vi.mock("bullmq", () => ({
  Queue: class { constructor(public name: string) {} },
  Worker: class {
    constructor(name: string, processor: any, opts: any) { h.ctor(name, processor, opts); }
    on() { return this; }
    close(force?: boolean) { return h.closeImpl ? h.closeImpl(force) : Promise.resolve(); }
  },
}));
vi.mock("../redis", () => ({ redis: {} }));
vi.mock("../sentry", () => ({ captureException: vi.fn() }));
vi.mock("../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

beforeEach(() => { h.ctor.mockClear(); h.closeImpl = null; });

describe("resolveRunWorkerConcurrency", () => {
  it("defaults to 1 when unset or blank", async () => {
    const { resolveRunWorkerConcurrency } = await import("../worker-config");
    expect(resolveRunWorkerConcurrency(undefined)).toBe(1);
    expect(resolveRunWorkerConcurrency("")).toBe(1);
  });
  it("accepts integers 1..16", async () => {
    const { resolveRunWorkerConcurrency } = await import("../worker-config");
    expect(resolveRunWorkerConcurrency("4")).toBe(4);
    expect(resolveRunWorkerConcurrency("16")).toBe(16);
  });
  it("falls back to 1 on junk or out-of-range values", async () => {
    const { resolveRunWorkerConcurrency } = await import("../worker-config");
    for (const v of ["0", "-2", "17", "2.5", "abc", "NaN"]) {
      expect(resolveRunWorkerConcurrency(v)).toBe(1);
    }
  });
});

describe("isWorkerEnabled", () => {
  it("is true by default and false only for explicit off values", async () => {
    const { isWorkerEnabled } = await import("../worker-config");
    expect(isWorkerEnabled(undefined)).toBe(true);
    expect(isWorkerEnabled("true")).toBe(true);
    for (const v of ["false", "0", "OFF", " no "]) expect(isWorkerEnabled(v)).toBe(false);
  });
});

describe("createWorker concurrency passthrough", () => {
  it("forwards concurrency to the BullMQ worker", async () => {
    const { createWorker } = await import("../queue");
    createWorker("q", async () => {}, { concurrency: 3 });
    expect(h.ctor.mock.calls.at(-1)![2].concurrency).toBe(3);
  });
});

describe("closeWorkers", () => {
  it("closes every created worker gracefully (no force) and forgets them", async () => {
    const calls: Array<boolean | undefined> = [];
    h.closeImpl = async (force) => { calls.push(force); };
    const { createWorker, closeWorkers } = await import("../queue");
    createWorker("a", async () => {});
    createWorker("b", async () => {});
    await closeWorkers(1000);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    expect(calls.every((f) => f === undefined)).toBe(true);
    calls.length = 0;
    await closeWorkers(1000); // already drained → no-op
    expect(calls).toHaveLength(0);
  });

  it("stops waiting after the timeout when in-flight jobs never drain (no second close)", async () => {
    const calls: Array<boolean | undefined> = [];
    // Like BullMQ: close() memoizes `closing`, so a graceful close that never
    // settles also makes close(true) hang. closeWorkers must not depend on it.
    h.closeImpl = (force) => {
      calls.push(force);
      return new Promise<void>(() => {});
    };
    const { createWorker, closeWorkers } = await import("../queue");
    createWorker("slow", async () => {});
    const started = Date.now();
    await closeWorkers(20);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(calls.every((f) => f === undefined)).toBe(true);
  });
});
