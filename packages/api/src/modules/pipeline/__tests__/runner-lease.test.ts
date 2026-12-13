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
      const lease = await import("../run-lease");
      const e = live(k);
      if (!e || e.v !== token) return 0;
      if (script === lease.RELEASE_SCRIPT) {
        store.delete(k);
        return 1;
      }
      e.exp = Date.now() + Number(ttl);
      return 1;
    },
  };
  return {
    fake,
    processor: null as null | ((job: unknown, token?: string) => Promise<void>),
    row: {} as Record<string, any>,
    statusWrites: [] as string[],
    sideWrites: [] as string[],
    recover: vi.fn(),
    executeStep: vi.fn(),
    checkGovernance: vi.fn(),
  };
});

vi.mock("../../../lib/redis", () => ({ redis: h.fake }));
vi.mock("../../../lib/queue", () => ({
  runQueue: { add: vi.fn() },
  scheduleQueue: { add: vi.fn() },
  createWorker: (_q: string, p: (job: unknown, token?: string) => Promise<void>) => {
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
    findFirst: vi.fn(async (args: any) => {
      const out: Record<string, any> = {};
      for (const k of Object.keys(args?.select ?? {})) out[k] = h.row[k] ?? null;
      return out;
    }),
    updateMany: vi.fn(async (args: any) => {
      if (args.data.status) {
        h.statusWrites.push(args.data.status);
        h.row.status = args.data.status;
      }
      if ("state" in args.data) h.row.state = args.data.state;
      return { count: 1 };
    }),
    update: vi.fn(async () => (h.sideWrites.push("run.update"), {})),
  };
  return {
    prisma: {
      run,
      runStep: { findMany: vi.fn(async () => []), aggregate: vi.fn(async () => ({ _sum: { costUsd: null } })) },
      activityLog: { create: vi.fn(async (a: any) => (a?.data?.action !== "run.execute" && h.sideWrites.push("activity:" + a?.data?.action), {})) },
    },
  };
});
vi.mock("../executor", () => ({
  executeStep: h.executeStep,
  checkGovernance: h.checkGovernance,
  planResume: () => ({ skip: new Set(), seededCost: 0 }),
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn(async () => {}) }));
vi.mock("../../billing/metering", () => ({ incrementMeter: vi.fn(async () => { h.sideWrites.push("meter"); }), checkQuota: vi.fn(), claimQuota: vi.fn() }));
vi.mock("../../run/crash-recovery", () => ({ recoverCrashedRun: (...a: unknown[]) => h.recover(...a) }));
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

import { DelayedError, UnrecoverableError } from "bullmq";
import { initPipelineRunner } from "../runner";
import { acquireRunLease, runLeaseKey, getLeaseRefusedCount, RUN_LEASE_TTL_MS, RELEASE_SCRIPT, RENEW_SCRIPT, LeaseLostError } from "../run-lease";

const delayed: Array<{ id: string; ts: number }> = [];
const job = (id: string, leaseWaits = 0) => ({
  id,
  data: { runId: "run-1", tenantId: "t1", leaseWaits } as Record<string, unknown>,
  updateData: vi.fn(async function (this: any, d: Record<string, unknown>) {
    this.data = d;
  }),
  moveToDelayed: vi.fn(async (ts: number) => void delayed.push({ id, ts })),
});
const okStep = { stepId: "st1", status: "COMPLETED", reasoning: "r", output: { x: 1 }, costUsd: 0, toolCallIds: [] };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

beforeEach(() => {
  h.fake.store.clear();
  h.fake.down = false;
  h.statusWrites.length = 0;
  h.sideWrites.length = 0;
  h.recover.mockReset().mockResolvedValue({ action: "resumed", retryCount: 1 });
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
    const a = h.processor!(job("j1"), "tok");
    const b = h.processor!(job("j2"), "tok");
    const settled = Promise.allSettled([a, b]); // attach handlers now (b rejects early)
    await sleep(20);
    release();
    const [ra, rb] = await settled;
    expect(ra.status).toBe("fulfilled");
    expect(rb.status === "rejected" && rb.reason instanceof DelayedError).toBe(true);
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
    const first = h.processor!(job("j1"), "tok");
    await sleep(20);
    await expect(h.processor!(job("resume-dup"), "tok")).rejects.toBeInstanceOf(DelayedError);
    expect(h.executeStep).toHaveBeenCalledTimes(1); // only the first job's step 1, still blocked
    release();
    await first;
    expect(h.executeStep).toHaveBeenCalledTimes(2);
  });

  it("releases the lease after the run so a later legit job (resume) can execute", async () => {
    await h.processor!(job("j1"), "tok");
    expect(h.fake.store.has(runLeaseKey("run-1"))).toBe(false);
    h.row.status = "RUNNING";
    await h.processor!(job("j2"), "tok");
    expect(h.executeStep).toHaveBeenCalledTimes(4);
  });

  it("owner crash (no renewal): after the TTL a new job takes over", async () => {
    // a crashed owner left its key and never renews
    await h.fake.set(runLeaseKey("run-1"), "dead-owner", "PX", 50, "NX");
    await expect(h.processor!(job("j-early"), "tok")).rejects.toBeInstanceOf(DelayedError); // within TTL: refused, retryable
    expect(h.executeStep).not.toHaveBeenCalled();
    await sleep(70);
    await h.processor!(job("j-redelivered"), "tok");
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
    const p = h.processor!(job("j1"), "tok");
    const outcome = expect(p).rejects.toBeInstanceOf(LeaseLostError); // retryable error, not a silent return
    await vi.advanceTimersByTimeAsync(RUN_LEASE_TTL_MS / 3 + 10);
    release();
    await outcome;
    expect(h.executeStep).toHaveBeenCalledTimes(1); // step 2 never started
    expect(h.statusWrites).toEqual(["RUNNING"]); // no COMPLETED / FAILED written
    // the in-flight step returned AFTER the loss: no cost / meter / activity write (only the start-of-run row)
    expect(h.sideWrites).toEqual([]);
    expect(h.fake.store.get(runLeaseKey("run-1"))?.v).toBe("usurper"); // not deleted by us
  });

  it("a job woken from a lease wait is not counted as a crash redelivery (attemptsStarted minus leaseWaits)", async () => {
    process.env.JOB_STATE_DUAL_WRITE = "true";
    try {
      h.row.status = "RUNNING";
      h.row.state = "RUNNING";
      await h.processor!({ ...job("j-woken", 1), attemptsMade: 0, attemptsStarted: 2 }, "tok");
      expect(h.recover).not.toHaveBeenCalled();
      h.row.status = "RUNNING";
      h.row.state = "RUNNING";
      // control: a genuine redelivery (no lease waits) still goes through crash recovery
      await h.processor!({ ...job("j-real", 0), attemptsMade: 0, attemptsStarted: 2 }, "tok");
      expect(h.recover).toHaveBeenCalledTimes(1);
    } finally {
      delete process.env.JOB_STATE_DUAL_WRITE;
    }
  });

  it("redelivery of a crashed owner's job before the TTL lapses is handed back for retry (delayed), then runs after the TTL", async () => {
    h.row.status = "RUNNING";
    delayed.length = 0;
    await h.fake.set(runLeaseKey("run-1"), "dead-owner", "PX", 80, "NX");
    const redelivered = { ...job("j-stalled"), attemptsMade: 0, attemptsStarted: 2 };
    await expect(h.processor!(redelivered, "tok")).rejects.toBeInstanceOf(DelayedError);
    expect(delayed).toHaveLength(1);
    expect(delayed[0].ts).toBeGreaterThan(Date.now());
    expect(redelivered.data.leaseWaits).toBe(1);
    expect(h.executeStep).not.toHaveBeenCalled();
    await sleep(120); // owner never renewed: TTL lapsed
    await h.processor!(redelivered, "tok");
    expect(h.executeStep).toHaveBeenCalledTimes(2);
  });

  it("duplicate job: once the first finished, the delayed second sees the terminal state and does not execute", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    h.executeStep.mockImplementation(async () => {
      await gate;
      return okStep;
    });
    const first = h.processor!(job("j1"), "tok");
    await sleep(20);
    const second = job("j2");
    await expect(h.processor!(second, "tok")).rejects.toBeInstanceOf(DelayedError);
    release();
    await first;
    expect(h.row.status).toBe("COMPLETED");
    const callsAfterFirst = h.executeStep.mock.calls.length;
    const writesAfterFirst = h.statusWrites.length;
    await h.processor!(second, "tok"); // delayed job wakes up
    expect(h.executeStep.mock.calls.length).toBe(callsAfterFirst);
    expect(h.statusWrites.length).toBe(writesAfterFirst);
  });

  it("lease wait is bounded: after the cap the job fails visibly (unrecoverable), run state untouched", async () => {
    await h.fake.set(runLeaseKey("run-1"), "someone", "PX", 60_000, "NX");
    delayed.length = 0;
    await expect(h.processor!(job("j-capped", 100), "tok")).rejects.toBeInstanceOf(UnrecoverableError);
    expect(delayed).toHaveLength(0);
    expect(h.executeStep).not.toHaveBeenCalled();
    expect(h.statusWrites).toEqual([]);
  });

  it("compare-and-delete: wrong token deletes nothing, right token deletes", async () => {
    await h.fake.set(runLeaseKey("run-7"), "owner", "PX", 10_000, "NX");
    expect(await h.fake.eval(RELEASE_SCRIPT, 1, runLeaseKey("run-7"), "intruder")).toBe(0);
    expect(h.fake.store.get(runLeaseKey("run-7"))?.v).toBe("owner");
    expect(await h.fake.eval(RELEASE_SCRIPT, 1, runLeaseKey("run-7"), "owner")).toBe(1);
    expect(h.fake.store.has(runLeaseKey("run-7"))).toBe(false);
  });

  it("compare-and-pexpire: wrong token extends nothing, right token extends", async () => {
    await h.fake.set(runLeaseKey("run-6"), "owner", "PX", 1_000, "NX");
    const before = h.fake.store.get(runLeaseKey("run-6"))!.exp;
    expect(await h.fake.eval(RENEW_SCRIPT, 1, runLeaseKey("run-6"), "intruder", 50_000)).toBe(0);
    expect(h.fake.store.get(runLeaseKey("run-6"))!.exp).toBe(before);
    expect(await h.fake.eval(RENEW_SCRIPT, 1, runLeaseKey("run-6"), "owner", 50_000)).toBe(1);
    expect(h.fake.store.get(runLeaseKey("run-6"))!.exp).toBeGreaterThan(before + 10_000);
    expect(h.fake.store.has(runLeaseKey("run-6"))).toBe(true);
  });

  it("Redis down: fail closed (job throws for BullMQ retry, nothing executes)", async () => {
    h.fake.down = true;
    await expect(h.processor!(job("j1"), "tok")).rejects.toThrow("redis down");
    expect(h.executeStep).not.toHaveBeenCalled();
    expect(h.statusWrites).toEqual([]);
  });
});
