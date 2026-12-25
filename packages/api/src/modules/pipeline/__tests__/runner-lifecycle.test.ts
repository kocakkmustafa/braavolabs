/**
 * BRA-P0-02c-4 — graph runner lifecycle writers go through `transitionRun`.
 * Drives the real `processRun` (via the captured BullMQ processor) against an
 * in-memory fake `runs` row so compare-and-set, the flag and the races are real.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const h = vi.hoisted(() => ({
  processor: null as null | ((job: unknown, token?: string) => Promise<void>),
  row: {} as Record<string, any>,
  /** Simulates a concurrent write landing between the runner's read and its write. */
  raceBeforeFinal: null as null | { status: string; state: string },
  updateManyCalls: [] as any[],
  events: [] as any[],
  activity: [] as any[],
  executeStep: vi.fn(),
  checkGovernance: vi.fn(),
  manager: vi.fn(),
  getJob: vi.fn(),
}));

vi.mock("../hierarchical-runner", () => ({ processHierarchicalRun: h.manager }));
vi.mock("../../../lib/redis", () => ({ redis: {} }));
vi.mock("../../../lib/queue", () => ({
  runQueue: { add: vi.fn(), getJob: h.getJob },
  scheduleQueue: { add: vi.fn() },
  createWorker: (_q: string, p: (job: unknown) => Promise<void>) => {
    h.processor = p;
  },
}));

function matches(where: Record<string, any>): boolean {
  for (const k of ["status", "state", "retryCount"]) {
    if (k in where && (Array.isArray(where[k]?.in) ? !where[k].in.includes(h.row[k]) : where[k] !== h.row[k])) return false;
  }
  return where.id === h.row.id;
}

vi.mock("../../../lib/db", () => {
  const run = {
    findUnique: vi.fn(async (args: any) => {
      if (args.select?.status) return { status: h.row.status };
      return {
        ...h.row,
        pipelineId: "pipe-1",
        trigger: h.row.trigger ?? "MANUAL",
        input: {},
        pipeline: {
          name: "P",
          pipelineType: h.row.pipelineType ?? "SEQUENTIAL",
          steps: [{ name: "s1", order: 0, agentId: "a1" }],
          company: { tenantId: "t1", agents: [] },
        },
      };
    }),
    findFirst: vi.fn(async (args: any) => {
      const sel = args.select ?? {};
      const out: Record<string, any> = {};
      for (const k of Object.keys(sel)) out[k] = h.row[k] ?? null;
      return out;
    }),
    updateMany: vi.fn(async (args: any) => {
      h.updateManyCalls.push(args);
      if (h.raceBeforeFinal && args.data.status === "COMPLETED") {
        h.row.status = h.raceBeforeFinal.status;
        h.row.state = h.raceBeforeFinal.state;
      }
      if (!matches(args.where)) return { count: 0 };
      for (const [k, v] of Object.entries(args.data)) {
        if (v && typeof v === "object" && "increment" in (v as any)) h.row[k] = (h.row[k] ?? 0) + (v as any).increment;
        else h.row[k] = v;
      }
      return { count: 1 };
    }),
    update: vi.fn(async () => ({})),
  };
  const prisma = {
    run,
    runStep: { findMany: vi.fn(async () => []), aggregate: vi.fn(async () => ({ _sum: { costUsd: null } })) },
    approval: { findFirst: async () => null, findMany: async () => [] }, $queryRaw: async () => [], // no open approval
    activityLog: { findFirst: async () => null, create: vi.fn(async (a: any) => h.activity.push(a.data.action)) },
  };
  // BRA-555: the run-cost seed reads rows and sum in one `tenantTx`
  return { prisma, tenantTx: async (fn: (tx: unknown) => unknown) => fn(prisma) };
});

vi.mock("../executor", () => ({
  executeStep: h.executeStep,
  checkGovernance: h.checkGovernance,
  planResume: () => ({ skip: new Set(), seededCost: 0 }),
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn(async (_id: string, e: any) => h.events.push(e.type)) }));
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

const job = (extra: Record<string, unknown> = {}) => ({ id: "j1", data: { runId: "run-1", tenantId: "t1" }, ...extra });
const okStep = { stepId: "st1", status: "COMPLETED", reasoning: "r", output: { x: 1 }, costUsd: 0.01, toolCallIds: [] };

function setRow(r: Record<string, any>) {
  h.row = { id: "run-1", status: "PENDING", state: null, retryCount: 0, jobBudget: null, ...r };
}
async function run(extra?: Record<string, unknown>) {
  await h.processor!(job(extra));
}
const namesState = () =>
  h.updateManyCalls.some((c) => "state" in c.data || "state" in c.where || "retryCount" in c.where || "retryCount" in c.data);

beforeEach(() => {
  h.manager.mockReset();
  h.events.length = 0;
  h.activity.length = 0;
  h.updateManyCalls.length = 0;
  h.raceBeforeFinal = null;
  h.executeStep.mockReset().mockResolvedValue(okStep);
  h.checkGovernance.mockReset().mockResolvedValue({ allowed: true });
  initPipelineRunner();
});
afterEach(() => {
  delete process.env.JOB_STATE_DUAL_WRITE;
});

describe("graph runner — flag OFF (legacy behaviour)", () => {
  it("writes RUNNING then COMPLETED through status-only CAS; never names state/retry_count", async () => {
    setRow({ status: "PENDING" });
    await run();
    expect(h.row.status).toBe("COMPLETED");
    expect(h.updateManyCalls[0].data.status).toBe("RUNNING");
    expect(h.updateManyCalls[0].data.startedAt).toBeInstanceOf(Date);
    expect(namesState()).toBe(false);
    expect(h.events).toEqual(["RUN_STARTED", "RUN_COMPLETED"]);
    expect(h.activity).toEqual(["run.execute", "run_step.complete", "run.completed"]);
  });

  it("failed step finalizes FAILED with the reason", async () => {
    setRow({});
    h.executeStep.mockResolvedValue({ ...okStep, status: "FAILED", reasoning: "boom" });
    await run();
    expect(h.row.status).toBe("FAILED");
    expect(h.row.error).toBe("boom");
    expect(h.events).toContain("RUN_FAILED");
  });

  it("final CAS lost (run flipped to CANCELLED between read and write): not overwritten, no side effects", async () => {
    setRow({});
    h.raceBeforeFinal = { status: "CANCELLED", state: "CANCELLED" };
    await run();
    expect(h.row.status).toBe("CANCELLED");
    expect(h.events).not.toContain("RUN_COMPLETED");
    expect(h.activity).not.toContain("run.completed");
  });

  it("redelivered job does NOT touch retry_count (flag off)", async () => {
    setRow({ status: "RUNNING" });
    await run({ attemptsMade: 1 });
    expect(h.row.retryCount).toBe(0);
    expect(namesState()).toBe(false);
  });
});

describe("processRun ikinci bariyer (BRA-P0-03e-b) — PENDING/RUNNING dışı koşu yürütülmez", () => {
  for (const flag of ["off", "on"] as const) {
    for (const status of ["COMPLETED", "FAILED", "CANCELLED", "PAUSED", "WAITING_APPROVAL"]) {
      it(`flag ${flag}: ${status} koşu için gelen iş reddedilir (yazım yok, adım yürütülmez)`, async () => {
        if (flag === "on") process.env.JOB_STATE_DUAL_WRITE = "true";
        setRow({ status, state: flag === "on" ? status : null });
        await run();
        expect(h.row.status).toBe(status);
        expect(h.updateManyCalls).toHaveLength(0);
        expect(h.executeStep).not.toHaveBeenCalled();
        expect(h.events).not.toContain("RUN_STARTED");
      });
    }
  }

  it("PENDING ve RUNNING (resume/yeniden teslim) koşular yürütülmeye devam eder", async () => {
    for (const status of ["PENDING", "RUNNING"]) {
      h.executeStep.mockClear();
      setRow({ status });
      await run();
      expect(h.executeStep).toHaveBeenCalled();
      expect(h.row.status).toBe("COMPLETED");
    }
  });
});

describe("graph runner — flag ON", () => {
  beforeEach(() => {
    process.env.JOB_STATE_DUAL_WRITE = "true";
  });

  it("READY→RUNNING→COMPLETED writes state with status in the same update", async () => {
    setRow({ status: "PENDING", state: "READY" });
    await run();
    expect(h.row).toMatchObject({ status: "COMPLETED", state: "COMPLETED" });
    expect(h.updateManyCalls[0].where).toMatchObject({ status: "PENDING", state: "READY" });
    expect(h.updateManyCalls[0].data).toMatchObject({ status: "RUNNING", state: "RUNNING" });
    expect(h.events).toEqual(["RUN_STARTED", "RUN_COMPLETED"]);
  });

  it("re-pickup of a RUNNING run still refreshes started_at (timeoutMs stays a per-leg bound)", async () => {
    setRow({ status: "RUNNING", state: "RUNNING", startedAt: new Date(0) });
    await run();
    expect(h.row.startedAt.getTime()).toBeGreaterThan(0);
    expect(h.row.state).toBe("COMPLETED");
  });

  it("RESUMING is advanced to RUNNING by the runner ((e))", async () => {
    setRow({ status: "RUNNING", state: "RESUMING" });
    await run();
    expect(h.updateManyCalls[0].where).toMatchObject({ state: "RESUMING" });
    expect(h.updateManyCalls[0].data).toMatchObject({ state: "RUNNING" });
    expect(h.row.state).toBe("COMPLETED");
  });

  it("PAUSED→COMPLETED race: operator paused mid-step; run stays PAUSED, no completion side effects", async () => {
    setRow({ status: "PENDING", state: "READY" });
    h.executeStep.mockImplementation(async () => {
      h.row.status = "PAUSED";
      h.row.state = "PAUSED";
      return okStep;
    });
    await run();
    expect(h.row).toMatchObject({ status: "PAUSED", state: "PAUSED" });
    expect(h.events).toEqual(["RUN_STARTED"]);
    expect(h.activity).not.toContain("run.completed");
  });

  it("CAS lost to a concurrent CANCELLED between read and write: re-read, run stays CANCELLED, clean exit", async () => {
    setRow({ status: "PENDING", state: "READY" });
    h.raceBeforeFinal = { status: "CANCELLED", state: "CANCELLED" };
    await run();
    expect(h.row).toMatchObject({ status: "CANCELLED", state: "CANCELLED" });
    expect(h.events).not.toContain("RUN_COMPLETED");
    expect(h.activity).not.toContain("run.completed");
  });

  it("a run cancelled before pickup is not started (no step, no events)", async () => {
    setRow({ status: "CANCELLED", state: "CANCELLED" });
    await run();
    expect(h.executeStep).not.toHaveBeenCalled();
    expect(h.events).toEqual([]);
    expect(h.activity).toEqual([]);
    expect(h.row.status).toBe("CANCELLED");
  });

  it("governance stop writes FAILED via transitionRun", async () => {
    setRow({ status: "PENDING", state: "READY" });
    h.checkGovernance.mockResolvedValue({ allowed: false, reason: "no money" });
    await run();
    expect(h.row).toMatchObject({ status: "FAILED", state: "FAILED", error: "no money" });
    expect(h.activity).toContain("run.governance_stop");
  });

  describe("crash recovery retry_count", () => {
    it("redelivered job on a crashed RUNNING run consumes one retry, resumes, completes", async () => {
      setRow({ status: "RUNNING", state: "RUNNING", retryCount: 0, jobBudget: { maxRetries: 2 } });
      await run({ attemptsMade: 1 });
      expect(h.row.retryCount).toBe(1);
      expect(h.row.state).toBe("COMPLETED");
      const rec = h.updateManyCalls[0];
      expect(rec.where).toMatchObject({ state: "RUNNING", retryCount: 0 });
      expect(rec.data).toMatchObject({ state: "RESUMING", status: "RUNNING", retryCount: { increment: 1 } });
    });

    it("retries exhausted: run FAILED, no step executed, failed bookkeeping written (activity + RUN_FAILED)", async () => {
      setRow({ status: "RUNNING", state: "RUNNING", retryCount: 2, jobBudget: { maxRetries: 2 } });
      await run({ attemptsMade: 1 });
      expect(h.row).toMatchObject({ status: "FAILED", state: "FAILED", retryCount: 2 });
      expect(h.row.error).toContain("retries_exhausted");
      expect(h.executeStep).not.toHaveBeenCalled();
      expect(h.events).toEqual(["RUN_FAILED"]);
      expect(h.activity).toEqual(["run.failed"]);
    });

    it("attemptsStarted > 1 alone triggers recovery", async () => {
      setRow({ status: "RUNNING", state: "RUNNING", retryCount: 0 });
      await run({ attemptsStarted: 2 });
      expect(h.updateManyCalls[0].data).toMatchObject({ state: "RESUMING", retryCount: { increment: 1 } });
      expect(h.row.retryCount).toBe(1);
    });

    it("stalledCounter > 0 alone triggers recovery", async () => {
      setRow({ status: "RUNNING", state: "RUNNING", retryCount: 0 });
      await run({ stalledCounter: 1 });
      expect(h.row.retryCount).toBe(1);
    });

    it("no budget = no retry ceiling: a high retry_count still resumes", async () => {
      setRow({ status: "RUNNING", state: "RUNNING", retryCount: 50, jobBudget: null });
      await run({ attemptsMade: 1 });
      expect(h.row.retryCount).toBe(51);
      expect(h.row.state).toBe("COMPLETED");
    });

    it("malformed budget fails closed (maxRetries 0): run FAILED with bookkeeping", async () => {
      setRow({ status: "RUNNING", state: "RUNNING", retryCount: 0, jobBudget: { maxRetries: "lots" } });
      await run({ attemptsMade: 1 });
      expect(h.row).toMatchObject({ status: "FAILED", state: "FAILED", retryCount: 0 });
      expect(h.executeStep).not.toHaveBeenCalled();
      expect(h.events).toEqual(["RUN_FAILED"]);
    });

    it("first delivery never consumes a retry", async () => {
      setRow({ status: "RUNNING", state: "RUNNING", retryCount: 0 });
      await run({ attemptsMade: 0, attemptsStarted: 1 });
      expect(h.row.retryCount).toBe(0);
    });

    it("lost retry CAS (two workers): loser exits without side effects", async () => {
      setRow({ status: "RUNNING", state: "RUNNING", retryCount: 0 });
      const db = (await import("../../../lib/db")).prisma as any;
      db.run.findFirst.mockImplementationOnce(async () => {
        const snap = { status: "RUNNING", state: "RUNNING", retryCount: 0 };
        h.row.retryCount = 1; // the other worker consumed it first
        return snap;
      });
      await run({ attemptsMade: 1 });
      expect(h.executeStep).not.toHaveBeenCalled();
      expect(h.events).toEqual([]);
      expect(h.row.retryCount).toBe(1);
    });
  });
});

describe("final job-budget check after the last order group (BRA-155)", () => {
  const finalCalls = () => h.checkGovernance.mock.calls.filter((c) => (c[3] as { finalJobBudget?: boolean } | undefined)?.finalJobBudget === true);

  for (const flag of ["false", "true"]) {
    it(`last step overshoots the job budget → run FAILED with the reason, not COMPLETED (flag ${flag})`, async () => {
      process.env.JOB_STATE_DUAL_WRITE = flag;
      setRow({ status: "PENDING", state: "READY", jobBudget: { maxUsd: 0.005 } });
      // the pre-group check passes (nothing was spent yet); the strict end-of-run check sees the overshoot
      h.checkGovernance.mockImplementation(async (_id: string, _tenant: string, _cost: number, opts?: { finalJobBudget?: boolean }) =>
        opts?.finalJobBudget ? { allowed: false, reason: "Job budget exceeded: usd" } : { allowed: true });
      await run();
      expect(h.row.status).toBe("FAILED");
      expect(h.row.error).toBe("Job budget exceeded: usd");
      expect(h.activity).toContain("run.failed");
      expect(h.activity).not.toContain("run.completed");
      expect(h.events).toContain("RUN_FAILED");
      expect(h.events).not.toContain("RUN_COMPLETED");
      // the final check got the run's TOTAL cost (the one step's 0.01)
      expect(finalCalls()).toHaveLength(1);
      expect(finalCalls()[0][1]).toBe("t1"); // BRA-212: the run's own tenant is passed
      expect(finalCalls()[0][2]).toBeCloseTo(0.01, 6);
    });

    it(`within budget (or no budget) → COMPLETED as before; the final check still ran once (flag ${flag})`, async () => {
      process.env.JOB_STATE_DUAL_WRITE = flag;
      setRow({ status: "PENDING", state: "READY" });
      await run();
      expect(h.row.status).toBe("COMPLETED");
      expect(h.events).toContain("RUN_COMPLETED");
      expect(finalCalls()).toHaveLength(1);
    });
  }

  it("BRA-212: the pre-group check and the final check both go to the engine with the run's own tenant", async () => {
    setRow({ status: "PENDING", state: "READY" });
    await run();
    const calls = h.checkGovernance.mock.calls;
    expect(calls.length).toBeGreaterThanOrEqual(2); // one before the order group + the final one
    expect(calls.some((c) => (c[3] as { finalJobBudget?: boolean } | undefined)?.finalJobBudget !== true)).toBe(true);
    for (const c of calls) expect(c.slice(0, 2)).toEqual(["run-1", "t1"]);
    expect(h.checkGovernance).toHaveBeenCalledWith("run-1", "t1", expect.any(Number));
    expect(h.checkGovernance).toHaveBeenCalledWith("run-1", "t1", expect.any(Number), { finalJobBudget: true });
  });

  it("a run that already failed on a step is not re-checked (the step's reason stays the run error)", async () => {
    setRow({ status: "PENDING", state: "READY" });
    h.executeStep.mockResolvedValue({ ...okStep, status: "FAILED", reasoning: "step broke" });
    await run();
    expect(h.row.status).toBe("FAILED");
    expect(h.row.error).toBe("step broke");
    expect(finalCalls()).toHaveLength(0);
  });
});

it("AJS-12: the manager runner gets the origin the server stored on the run, not one from the job", async () => {
  setRow({ pipelineType: "HIERARCHICAL", status: "RUNNING", state: "RUNNING", trigger: "webhook:lead", ownerUserId: null, idempotencyKey: "k-12345678" });
  await run({ data: { runId: "run-1", tenantId: "t1", trigger: "manual", ownerUserId: "attacker" } });
  expect(h.manager.mock.calls[0][0].origin).toEqual({ trigger: "webhook:lead", ownerUserId: null, idempotencyKey: "k-12345678" });
});

describe("BRA-209: verify the previous manager job before takeover", () => {
  beforeEach(() => {
    h.getJob.mockReset();
    setRow({ pipelineType: "HIERARCHICAL", status: "RUNNING", state: "RUNNING" });
  });

  const finished = async (id = "previous"): Promise<boolean> => {
    await run();
    const { ownerFinished } = h.manager.mock.calls[0][0];
    return ownerFinished(id);
  };

  it("accepts an evicted queue job", async () => {
    h.getJob.mockResolvedValue(undefined);
    expect(await finished()).toBe(true);
    expect(h.getJob).toHaveBeenCalledWith("previous");
  });

  it.each([
    ["completed", true], ["failed", true], ["active", false], ["waiting", false],
    ["delayed", false], ["unknown", false],
  ] as const)("checks a matching job in state %s", async (state, expected) => {
    h.getJob.mockResolvedValue({ id: "previous", data: job().data, getState: async () => state });
    expect(await finished()).toBe(expected);
  });

  it.each([{ runId: "other-run" }, { tenantId: "other-tenant" }])(
    "cannot use a completed job from a different scope (%o)", async (change) => {
      h.getJob.mockResolvedValue({ id: "previous", data: { ...job().data, ...change }, getState: async () => "completed" });
      expect(await finished()).toBe(false);
    },
  );

  it("cannot take over its own job even if it disappeared from the queue", async () => {
    h.getJob.mockResolvedValue(undefined);
    expect(await finished(job().id)).toBe(false);
  });

  it.each(["lookup", "state"])("a failed %s read does not prove the owner finished", async (read) => {
    const error = new Error("queue unavailable");
    if (read === "lookup") h.getJob.mockRejectedValue(error);
    else h.getJob.mockResolvedValue({ id: "previous", data: job().data, getState: vi.fn().mockRejectedValue(error) });
    expect(await finished()).toBe(false);
  });
});

describe("BRA-209: a busy manager delays its own delivery", () => {
  beforeEach(() => {
    process.env.JOB_STATE_DUAL_WRITE = "true";
    setRow({ pipelineType: "HIERARCHICAL", status: "RUNNING", state: "RUNNING", jobBudget: { maxRetries: 0 } });
  });

  const pickup = (data: unknown = { runId: "run-1" }, attemptsStarted = 1) => ({
    id: "decision", data, attemptsStarted, attemptsMade: 0, stalledCounter: 0,
    updateData: vi.fn().mockResolvedValue(undefined), moveToDelayed: vi.fn().mockResolvedValue(undefined),
  });
  const defer = async (current = pickup()) => {
    h.manager.mockImplementationOnce(({ deferBusy }) => deferBusy());
    const now = Date.now();
    await expect(h.processor!(current, "lease")).rejects.toMatchObject({ name: "DelayedError" });
    const [at, token] = current.moveToDelayed.mock.calls[0];
    expect(at).toBeGreaterThan(now);
    expect(token).toBe("lease");
    const data = current.updateData.mock.calls[0][0];
    expect(JSON.stringify(data)).not.toContain("lease");
    return pickup(data, current.attemptsStarted + 1);
  };

  it("allows repeated waits with zero retries, including an old job without a tenant snapshot", async () => {
    const next = await defer(await defer());
    await h.processor!(next, "next");
    expect(h.manager).toHaveBeenCalledTimes(3);
    expect(h.row).toMatchObject({ status: "RUNNING", retryCount: 0 });
    expect(h.activity).toEqual(["run.execute"]);
    expect(h.events).toEqual(["RUN_STARTED"]);
  });

  it.each([{ attemptsMade: 1 }, { stalledCounter: 1 }, { attemptsStarted: 3 }, { id: "other" }])(
    "does not waive an unrelated crash or stale delay marker (%o)", async (change) => {
      const next = await defer();
      await h.processor!({ ...next, ...change }, "next");
      expect(h.manager).toHaveBeenCalledOnce();
      expect(h.row.status).toBe("FAILED");
      expect(h.row.error).toContain("retries_exhausted");
    },
  );

  it("a failed move stays a real failure and a retry still consumes its allowance", async () => {
    const current = pickup();
    current.moveToDelayed.mockRejectedValueOnce(new Error("move failed"));
    h.manager.mockImplementationOnce(({ deferBusy }) => deferBusy());
    await expect(h.processor!(current, "lease")).rejects.toThrow("move failed");
    const next = pickup(current.updateData.mock.calls[0][0], 2);
    await h.processor!({ ...next, attemptsMade: 1 }, "next");
    expect(h.row.status).toBe("FAILED");
  });

  it("a real crash before a delay is charged only once", async () => {
    h.row.jobBudget = { maxRetries: 1 };
    const current = { ...pickup(undefined, 2), attemptsMade: 1 };
    const next = await defer(current);
    await h.processor!({ ...next, attemptsMade: 1 }, "next");
    expect(h.row).toMatchObject({ status: "RUNNING", retryCount: 1 });
    expect(h.manager).toHaveBeenCalledTimes(2);
  });

  it("does not write a marker or release a job without a processor token", async () => {
    const current = pickup();
    h.manager.mockImplementationOnce(({ deferBusy }) => deferBusy());
    await expect(h.processor!(current)).rejects.toThrow("lock token");
    expect(current.updateData).not.toHaveBeenCalled();
    expect(current.moveToDelayed).not.toHaveBeenCalled();
  });
});

describe("KOD-02: a run started for one computer whose pipeline has work for the server by now", () => {
  it.each(["SEQUENTIAL", "HIERARCHICAL"])("%s: fails before any step, model or manager", async (pipelineType) => {
    setRow({ status: "PENDING", pipelineType, targetComputerId: "2b9a2c1e-1111-8222-8333-444455556666" });
    await run();
    expect(h.row.status).toBe("FAILED");
    expect(h.row.error).toMatch(/no longer a computer task/);
    expect(h.executeStep).not.toHaveBeenCalled();
    expect(h.manager).not.toHaveBeenCalled();
    expect(h.events).toEqual(["RUN_FAILED"]);
    expect(h.activity).toEqual(["run.failed"]);
  });
});
