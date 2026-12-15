/**
 * YENI-49 / BRA-211b r4: executeStep <-> run ownership wiring. A delivery that WAITS for another worker's park calls
 * `onWaitStart` once, and `onWaitEnd` (the ownership reclaim) on EVERY way out of the wait that goes on: the finished-sibling
 * ("completed") path included. A failed reclaim stands the delivery down (INTERRUPTED, nothing run).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const runFindUnique = vi.hoisted(() => vi.fn());
const stepFindMany = vi.hoisted(() => vi.fn());
const stepFindFirst = vi.hoisted(() => vi.fn());
const runStepCreate = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findUnique: (...a: unknown[]) => runFindUnique(...a) },
    runStep: {
      findMany: (...a: unknown[]) => stepFindMany(...a),
      findFirst: (...a: unknown[]) => stepFindFirst(...a),
      create: (...a: unknown[]) => runStepCreate(...a),
      update: vi.fn(),
      updateMany: vi.fn(),
    },
    approval: { count: vi.fn(() => Promise.resolve(0)), findMany: vi.fn(() => Promise.resolve([])), updateMany: vi.fn() },
    handoffLedger: { findFirst: vi.fn(() => Promise.resolve(null)), update: vi.fn() },
    toolCall: { createMany: vi.fn(), findMany: vi.fn(() => Promise.resolve([])) },
  },
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../lib/telemetry", () => ({
  withSpan: async (_n: string, fn: () => unknown) => fn(),
  toolCallCounter: { add: vi.fn() },
  stepDurationHistogram: { record: vi.fn() },
}));
vi.mock("../../run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

import { executeStep } from "../executor";
import { PARK_WAIT } from "../approval-resume";

const AGENT = { id: "a1", name: "Buyer", role: "buyer", systemPrompt: "sys", tools: [] as string[], model: null, maxTokens: null, autonomy: "BALANCED" };
const RUN = { id: "run-1", budgetUsd: 1, retryCount: 0, pipeline: { company: { id: "co-1", name: "Acme", tenantId: "t1", agents: [AGENT] } } };
const STEP = { name: "buy", agentRole: "buyer", order: 0 };

const racing = [{ id: "s1", status: "RUNNING", output: null, transcript: null, costUsd: 0, startedAt: new Date(), createdAt: new Date() }];

beforeEach(() => {
  process.env.EXACT_ACTION_APPROVAL = "true";
  PARK_WAIT.pollMs = 5;
  PARK_WAIT.maxMs = 5_000;
  runFindUnique.mockReset().mockResolvedValue(RUN);
  stepFindMany.mockReset();
  stepFindFirst.mockReset();
  // first look: a RUNNING row that is not parked (the delivery waits); then it is gone and a COMPLETED row exists
  stepFindMany.mockResolvedValueOnce(racing).mockResolvedValue([]);
  stepFindFirst.mockResolvedValue({ id: "s1", output: { text: "done" }, costUsd: 0.02 });
});
afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; });

describe("executeStep wait hooks (r4)", () => {
  it("a sibling completed while this delivery waited: onWaitStart once, onWaitEnd once (reclaim before reporting), result lateCompleted", async () => {
    const onWaitStart = vi.fn(async () => undefined);
    const onWaitEnd = vi.fn(async () => true);
    const r = await executeStep("run-1", STEP, 0, undefined, new Map(), { onWaitStart, onWaitEnd });
    expect(r.lateCompleted).toBe(true);
    expect(onWaitStart).toHaveBeenCalledTimes(1);
    expect(onWaitEnd).toHaveBeenCalledTimes(1);
  });

  it("the reclaim fails on the completed path: still reported lateCompleted (the runner reads the lost ownership and stands down, writing nothing)", async () => {
    const onWaitEnd = vi.fn(async () => false);
    const r = await executeStep("run-1", STEP, 0, undefined, new Map(), { onWaitStart: async () => undefined, onWaitEnd });
    expect(onWaitEnd).toHaveBeenCalledTimes(1);
    expect(r.lateCompleted).toBe(true);
  });
});

describe("owned deliveries waiting for a park", () => {
  it.each([true, false])("does not restart a RUNNING row after a wait (aged out = %s)", async (aged) => {
    PARK_WAIT.maxMs = 20;
    stepFindFirst.mockResolvedValue(null);
    const old = new Date(Date.now() - PARK_WAIT.runningWindowMs - 1);
    stepFindMany.mockResolvedValue(aged ? [{ ...racing[0], startedAt: old }] : racing);
    runStepCreate.mockClear();
    const result = await executeStep("run-1", STEP, 0, undefined, new Map(), { ownerId: "w-test" });
    expect(result.standDown).toBe(true);
    expect(runStepCreate).not.toHaveBeenCalled();
  });
});
