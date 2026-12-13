/**
 * BRA-211 — per-run lease. Drives the real `processRun` (captured BullMQ processor) with the real
 * lease module against an in-memory Redis fake that implements SET NX PX and the two Lua scripts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => {
  const store = new Map<string, { v: string; exp: number }>();
  const live = (k: string) => {
    const e = store.get(k);
    if (e && e.exp <= Date.now()) store.delete(k);
    return store.get(k);
  };
  const fake = {
    down: false,
    store,
    set: async (k: string, v: string, _px: string, ttl: number, _nx: string) => {
      if (fake.down) throw new Error("redis down");
      if (live(k)) return null;
      store.set(k, { v, exp: Date.now() + ttl });
      return "OK";
    },
    eval: async (script: string, _n: number, k: string, token: string, ttl?: number) => {
      if (fake.down) throw new Error("redis down");
      const e = live(k);
      if (!e || e.v !== token) return 0;
      if (script.includes('"del"')) {
        store.delete(k);
        return 1;
      }
      e.exp = Date.now() + Number(ttl);
      return 1;
    },
  };
  return {
    fake,
    processor: null as null | ((job: unknown) => Promise<void>),
    row: {} as Record<string, any>,
    statusWrites: [] as string[],
    executeStep: vi.fn(),
    checkGovernance: vi.fn(),
  };
});

vi.mock("../../../lib/redis", () => ({ redis: h.fake }));
vi.mock("../../../lib/queue", () => ({
  runQueue: { add: vi.fn() },
  scheduleQueue: { add: vi.fn() },
  createWorker: (_q: string, p: (job: unknown) => Promise<void>) => {
    h.processor = p;
  },
}));
vi.mock("../../../lib/db", () => {
  const run = {
    findUnique: vi.fn(async (args: any) => {
      if (args.select?.status) return { status: h.row.status };
      return {
        ...h.row,
        pipelineId: "pipe-1",
        trigger: "MANUAL",
        input: {},
        pipeline: {
          name: "P",
          pipelineType: "SEQUENTIAL",
          steps: [
            { name: "s1", order: 0, agentId: "a1" },
            { name: "s2", order: 1, agentId: "a1" },
          ],
          company: { tenantId: "t1", agents: [] },
        },
      };
    }),
    findFirst: vi.fn(async () => ({})),
    updateMany: vi.fn(async (args: any) => {
      if (args.data.status) {
        h.statusWrites.push(args.data.status);
        h.row.status = args.data.status;
      }
      return { count: 1 };
    }),
    update: vi.fn(async () => ({})),
  };
  return {
    prisma: {
      run,
      runStep: { findMany: vi.fn(async () => []), aggregate: vi.fn(async () => ({ _sum: { costUsd: null } })) },
      activityLog: { create: vi.fn(async () => ({})) },
    },
  };
});
vi.mock("../executor", () => ({
  executeStep: h.executeStep,
  checkGovernance: h.checkGovernance,
  planResume: () => ({ skip: new Set(), seededCost: 0 }),
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn(async () => {}) }));
vi.mock("../../billing/metering", () => ({ incrementMeter: vi.fn(), checkQuota: vi.fn(), claimQuota: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../config/env", () => ({ env: { SCHEDULER_TZ: "UTC" } }));
vi.mock("../../../lib/telemetry", () => {
  const c = { add: vi.fn(), record: vi.fn() };
  return {
    withSpan: vi.fn(),
    runCounter: c,
    runCompletedCounter: c,
    runFailedCounter: c,
    runDurationHistogram: c,
    runCostHistogram: c,
    governanceStopCounter: c,
  };
});

import { initPipelineRunner } from "../runner";
import { acquireRunLease, runLeaseKey, getLeaseRefusedCount, RUN_LEASE_TTL_MS } from "../run-lease";

const job = (id: string) => ({ id, data: { runId: "run-1", tenantId: "t1" } });
const okStep = { stepId: "st1", status: "COMPLETED", reasoning: "r", output: { x: 1 }, costUsd: 0, toolCallIds: [] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  h.fake.store.clear();
  h.fake.down = false;
  h.statusWrites.length = 0;
  h.row = { id: "run-1", status: "PENDING", state: null, retryCount: 0, jobBudget: null };
  h.executeStep.mockReset().mockResolvedValue(okStep);
  h.checkGovernance.mockReset().mockResolvedValue({ allowed: true });
  initPipelineRunner();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("BRA-211 run lease", () => {
  it("two concurrent jobs for the same PENDING run execute once", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.executeStep.mockImplementation(async () => {
      await gate;
      return okStep;
    });
    const a = h.processor!(job("j1"));
    const b = h.processor!(job("j2"));
    await sleep(20);
    release();
    await Promise.all([a, b]);
    // 2 steps, one execution of the run => 2 executeStep calls (not 4)
    expect(h.executeStep).toHaveBeenCalledTimes(2);
    expect(h.statusWrites.filter((s) => s === "COMPLETED")).toHaveLength(1);
    expect(getLeaseRefusedCount()).toBeGreaterThanOrEqual(1);
  });

  it("a duplicate job for a RUNNING run (resume while executing) executes once", async () => {
    h.row.status = "RUNNING";
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.executeStep.mockImplementation(async () => {
      await gate;
      return okStep;
    });
    const first = h.processor!(job("j1"));
    await sleep(20);
    await h.processor!(job("resume-dup")); // returns without executing
    expect(h.executeStep).toHaveBeenCalledTimes(1); // only the first job's step 1, still blocked
    release();
    await first;
    expect(h.executeStep).toHaveBeenCalledTimes(2);
  });

  it("releases the lease after the run so a later legit job (resume) can execute", async () => {
    await h.processor!(job("j1"));
    expect(h.fake.store.has(runLeaseKey("run-1"))).toBe(false);
    h.row.status = "RUNNING";
    await h.processor!(job("j2"));
    expect(h.executeStep).toHaveBeenCalledTimes(4);
  });

  it("owner crash (no renewal): after the TTL a new job takes over", async () => {
    // a crashed owner left its key and never renews
    await h.fake.set(runLeaseKey("run-1"), "dead-owner", "PX", 50, "NX");
    await h.processor!(job("j-early")); // within TTL: refused
    expect(h.executeStep).not.toHaveBeenCalled();
    await sleep(70);
    await h.processor!(job("j-redelivered"));
    expect(h.executeStep).toHaveBeenCalledTimes(2);
  });

  it("never releases or renews another owner's lease (token mismatch)", async () => {
    const mine = await acquireRunLease("run-9", { client: h.fake, ttlMs: 60 });
    expect(mine).not.toBeNull();
    // someone else now owns the key (mine expired and was re-taken)
    h.fake.store.set(runLeaseKey("run-9"), { v: "other", exp: Date.now() + 10_000 });
    await mine!.release();
    expect(h.fake.store.get(runLeaseKey("run-9"))?.v).toBe("other");
    expect(await h.fake.eval("pexpire", 1, runLeaseKey("run-9"), "not-the-token", 99_999)).toBe(0);
    expect(h.fake.store.get(runLeaseKey("run-9"))!.exp).toBeLessThan(Date.now() + 11_000);
  });

  it("heartbeat keeps the lease alive past the original TTL while the owner runs", async () => {
    const lease = await acquireRunLease("run-8", { client: h.fake, ttlMs: 240 });
    await sleep(650); // > 2x TTL, renewals every 80ms
    expect(h.fake.store.get(runLeaseKey("run-8"))?.v).toBe(lease!.token);
    expect(lease!.lost).toBe(false);
    await lease!.release();
    expect(h.fake.store.has(runLeaseKey("run-8"))).toBe(false);
  });

  it("lease lost mid-run: stops at the next step boundary and writes no further state", async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.executeStep.mockImplementationOnce(async () => {
      // another owner takes the key while step 1 runs; step 1 stays in flight until the heartbeat noticed
      h.fake.store.set(runLeaseKey("run-1"), { v: "usurper", exp: Date.now() + 10_000_000 });
      await gate;
      return okStep;
    });
    const p = h.processor!(job("j1"));
    await vi.advanceTimersByTimeAsync(RUN_LEASE_TTL_MS / 3 + 10);
    release();
    await p;
    expect(h.executeStep).toHaveBeenCalledTimes(1); // step 2 never started
    expect(h.statusWrites).toEqual(["RUNNING"]); // no COMPLETED / FAILED written
    expect(h.fake.store.get(runLeaseKey("run-1"))?.v).toBe("usurper"); // not deleted by us
  });

  it("Redis down: fail closed (job throws for BullMQ retry, nothing executes)", async () => {
    h.fake.down = true;
    await expect(h.processor!(job("j1"))).rejects.toThrow("redis down");
    expect(h.executeStep).not.toHaveBeenCalled();
    expect(h.statusWrites).toEqual([]);
  });
});
