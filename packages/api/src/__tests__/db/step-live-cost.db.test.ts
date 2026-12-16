/**
 * BRA-335 PR-2: a running step writes what it has PAID to its own row after every paid turn (raise-only), so a process that dies in the
 * middle of the step leaves the paid amount on the row (keşif K3). Real Postgres; only the agent loop is scripted: the fake loop reports its
 * paid amounts through `govContext.onPaid`, like the real one. The write is `writeStepCostFloor` (raise-only, tenant-scoped); a spy on
 * `prisma.runStep.updateMany` (floor-shaped calls = the ones with an `OR`) lets the tests make it slow, failing or never-returning.
 *
 * Crash window (documented, not tested away): between the provider's answer and the arrival of the write at most ONE paid turn can be lost.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const loopMock = vi.hoisted(() => vi.fn());
const events = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../lib/runEvents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runEvents")>();
  return { ...actual, publishRunEvent: async (runId: string, ev: { type: string }) => { events.list.push(ev.type); return actual.publishRunEvent(runId, ev as never); } };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const d = hasTestDb ? describe : describe.skip;
type LoopParams = { model?: string; govContext: { onPaid?: (d: number) => unknown; runStepId: string } };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const okResult = (extra: Record<string, unknown>) => ({ finalContent: "ok", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0, ...extra });
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

d("BRA-335 PR-2: the running step records what it has paid, turn by turn", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let agentId: string;
  let prisma: typeof import("../../lib/db").prisma;
  let executeStep: typeof import("../../modules/pipeline/executor").executeStep;
  let HandoffInterrupt: typeof import("../../modules/agent/claude").HandoffInterrupt;
  let ApprovalPauseInterrupt: typeof import("../../modules/agent/claude").ApprovalPauseInterrupt;
  let STEP_COST_DRAIN: { maxMs: number };
  const STEP = { name: "work", agentRole: "worker", order: 0 };
  const step = async (runId: string, workerId?: string, gen?: number) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, () =>
      workerId ? executeStep(runId, STEP, 0, {}, new Map(), { workerId, ...(gen !== undefined ? { recoveryGeneration: gen } : {}) }) : executeStep(runId, STEP, 0, {}),
    );
  };
  const inTenant = async (fn: () => Promise<void>) => { const { runWithTenant } = await import("../../lib/tenant-context"); await runWithTenant(seed.tenantId, fn); };
  const rowsOf = (runId: string) => db.runStep.findMany({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });
  const costOnRow = async (runId: string) => Number((await rowsOf(runId))[0]?.costUsd ?? 0);
  const newRun = async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 5 } });
    return runId;
  };
  const setAgent = (data: Record<string, unknown>) => db.agent.update({ where: { id: agentId }, data: { modelMode: "DIRECT", modelModeConfig: Prisma.DbNull, model: "claude-sonnet-5-5", ...data } as never });
  const waitFor = async (read: () => Promise<number>, want: number, ms = 2000) => {
    const t0 = Date.now();
    let v = await read();
    while (Math.abs(v - want) > 1e-6 && Date.now() - t0 < ms) { await sleep(20); v = await read(); }
    return v;
  };
  // BRA-535: wait on the CONDITION (the row reached at least `min`), never on a fixed sleep: how long a write takes depends on the
  // runner's load (cap 2000 ms, same as `waitFor`, so the default 5 s test timeout is never what fails). Returns the value read last; the caller still asserts it, so a write that never arrives still fails the test.
  const waitAtLeast = async (read: () => Promise<number>, min: number, ms = 2000) => {
    const t0 = Date.now();
    let v = await read();
    while (v < min - 1e-6 && Date.now() - t0 < ms) { await sleep(20); v = await read(); }
    return v;
  };

  // the floor-shaped writes (those with an OR on cost) seen by the spy, with an optional behaviour
  const floorWrites: number[] = [];
  let floorBehaviour: ((call: number) => Promise<unknown> | undefined) | null = null;
  let updateManySpy: ReturnType<typeof vi.spyOn>;
  let realUpdateMany: (a: never) => Promise<unknown>;
  const defaultSpyImpl = () => {
    updateManySpy.mockImplementation(((args: { where?: { OR?: unknown }; data?: { costUsd?: unknown } }) => {
      const isFloor = Boolean(args?.where?.OR) && typeof args?.data?.costUsd === "number";
      if (!isFloor) return realUpdateMany(args as never);
      floorWrites.push(args.data!.costUsd as number);
      const custom = floorBehaviour?.(floorWrites.length);
      return custom ?? realUpdateMany(args as never);
    }) as never);
  };
  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "live335");
    other = await seedTenant(db, "live335o");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Worker", role: "worker", systemPrompt: "sys", tools: [], autonomy: "AUTONOMOUS" } });
    ({ prisma } = await import("../../lib/db"));
    realUpdateMany = prisma.runStep.updateMany.bind(prisma.runStep) as never;
    updateManySpy = vi.spyOn(prisma.runStep, "updateMany");
    ({ executeStep } = await import("../../modules/pipeline/executor"));
    ({ HandoffInterrupt, ApprovalPauseInterrupt } = await import("../../modules/agent/claude"));
    ({ STEP_COST_DRAIN } = (await import("../../modules/pipeline/step-cost")) as unknown as { STEP_COST_DRAIN: { maxMs: number } });
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });
  beforeEach(async () => {
    loopMock.mockReset();
    events.list.length = 0;
    floorWrites.length = 0;
    floorBehaviour = null;
    delete process.env.EXACT_ACTION_APPROVAL;
    await setAgent({});
    defaultSpyImpl();
  });
  afterEach(() => { if (STEP_COST_DRAIN) STEP_COST_DRAIN.maxMs = 3000; });

  // ── (1) the crash window while the step is still running ──
  it("(1) three paid turns, then the 4th turn is in flight: the row already holds >= the first two turns, and soon exactly the first three", async () => {
    const runId = await newRun();
    let atFourth = 0;
    let settled = 0;
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      for (let i = 0; i < 3; i++) { await p.govContext.onPaid?.(0.1); await sleep(30); }
      atFourth = await waitAtLeast(() => costOnRow(runId), 0.2); // the step is still running; BRA-535: wait for the writes, not a fixed 30 ms
      settled = await waitFor(() => costOnRow(runId), 0.3, 2000);
      await p.govContext.onPaid?.(0.1);
      return okResult({ totalCostUsd: 0.4 });
    });
    const r = await step(runId);
    expect(atFourth).toBeGreaterThanOrEqual(0.2 - 1e-6);
    expect(settled).toBeCloseTo(0.3, 6);
    expect(r.status).toBe("COMPLETED");
    expect(await costOnRow(runId)).toBeCloseTo(0.4, 6);
  });

  // ── (2) the process dies: no exit branch runs ──
  it("(2) the process dies mid-step (no exit branch runs): the row holds the three paid turns", async () => {
    const runId = await newRun();
    let release!: (e: Error) => void;
    const hang = new Promise<never>((_, rej) => { release = rej; });
    hang.catch(() => {});
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      for (let i = 0; i < 3; i++) { await p.govContext.onPaid?.(0.1); await sleep(30); }
      return hang; // never returns: a dead process
    });
    const running = step(runId);
    const seen = await waitFor(() => costOnRow(runId), 0.3, 2000);
    const row = (await rowsOf(runId))[0];
    expect(seen).toBeCloseTo(0.3, 6);
    expect(row.status).toBe("RUNNING"); // no exit branch has touched it
    release(new Error("test cleanup"));
    await running;
  });

  // ── (3) a failing write ──
  it("(3) a write that fails changes neither the step result nor the returned cost; the next turn's write completes the floor; the log carries no error text", async () => {
    const { logger } = await import("../../lib/logger");
    const warn = vi.spyOn(logger, "warn");
    floorBehaviour = (n) => (n === 2 ? Promise.reject(new Error("boom-secret-sql-text")) : undefined);
    const unhandled: unknown[] = [];
    const onUnhandled = (e: unknown) => { unhandled.push(e); };
    process.on("unhandledRejection", onUnhandled);
    try {
      const runId = await newRun();
      const warnings = () => warn.mock.calls.filter((c) => /floor write failed/.test(String(c[1] ?? "")));
      let afterFailure = 0;
      let afterThird = 0;
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        p.govContext.onPaid?.(0.1);
        p.govContext.onPaid?.(0.1);
        // The tail coalesces pending turns while a write is in flight. Wait for the
        // failed second write before reporting turn three, even on a slow database.
        await vi.waitFor(() => expect(warnings()).toHaveLength(1), { interval: 20, timeout: 2000 });
        afterFailure = await costOnRow(runId);
        p.govContext.onPaid?.(0.1);
        afterThird = await waitFor(() => costOnRow(runId), 0.3, 2000);
        throw new Error("provider chain exhausted"); // exits through the failure branch
      });
      const r = await step(runId);
      expect(r.status).toBe("FAILED");
      expect(r.costUsd).toBeCloseTo(0.3, 9);
      expect(afterFailure).toBeCloseTo(0.1, 6);
      expect(afterThird).toBeCloseTo(0.3, 6);
      expect(floorWrites.length).toBeGreaterThanOrEqual(3);
      expect(floorWrites[1]).toBeCloseTo(0.2, 9);
      expect(floorWrites[2]).toBeCloseTo(0.3, 9);
      expect(warnings()).toHaveLength(1);
      expect(JSON.stringify(warnings())).not.toContain("boom-secret-sql-text");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]); // a failed write is swallowed, never left as an unhandled rejection
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
    }
  });

  // ── (4) slow writes never slow the turns ──
  it("(4) every write takes 500 ms, five fast turns: the turns do not wait; the queue is drained at the exit; the last value is right and nothing changes after the exit", async () => {
    const real = realUpdateMany;
    updateManySpy.mockImplementation(((args: { where?: { OR?: unknown }; data?: { costUsd?: unknown } }) => {
      const isFloor = Boolean(args?.where?.OR) && typeof args?.data?.costUsd === "number";
      if (!isFloor) return real(args as never);
      floorWrites.push(args.data!.costUsd as number);
      return turnsEnded.then(() => sleep(500)).then(() => real(args as never));
    }) as never);
    const runId = await newRun();
    let endTurns!: () => void;
    const turnsEnded = new Promise<void>((r) => { endTurns = r; }); // a write starts its 500 ms only after the five turns are over
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      for (let i = 0; i < 5; i++) await p.govContext.onPaid?.(0.1); // awaiting what onPaid returns: a blocking onPaid would show here
      // BRA-550: ORDER evidence instead of a wall-clock bound (a loaded runner stretches any millisecond limit). No write can finish before
      // the turns are over (each waits for `turnsEnded`), so a turn that waited for its write would never get here and the test would fail.
      endTurns();
      return okResult({ totalCostUsd: 0.5 });
    });
    const t0 = Date.now();
    const r = await step(runId);
    const stepMs = Date.now() - t0;
    expect(r.status).toBe("COMPLETED");
    expect(floorWrites.length).toBeGreaterThanOrEqual(1); // the writes were started while the turns ran, and the turns did not wait for them
    expect(stepMs).toBeLessThan(STEP_COST_DRAIN.maxMs + 1500);
    const atExit = await costOnRow(runId);
    expect(atExit).toBeCloseTo(0.5, 6);
    const writesAtExit = floorWrites.length;
    await sleep(1000);
    expect(await costOnRow(runId)).toBeCloseTo(atExit, 9);
    expect(floorWrites.length).toBe(writesAtExit); // no write starts after the step ended
  });

  // ── (5) the drain is bounded ──
  it("(5) a write that never returns: the step still ends inside the drain limit with the same result", async () => {
    STEP_COST_DRAIN.maxMs = 300;
    const real = realUpdateMany;
    updateManySpy.mockImplementation(((args: { where?: { OR?: unknown }; data?: { costUsd?: unknown } }) => {
      const isFloor = Boolean(args?.where?.OR) && typeof args?.data?.costUsd === "number";
      if (isFloor) { floorWrites.push(args.data!.costUsd as number); return new Promise(() => {}) as never; }
      return real(args as never);
    }) as never);
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); p.govContext.onPaid?.(0.2); return okResult({ totalCostUsd: 0.3 }); });
    const t0 = Date.now();
    const r = await step(runId);
    const ms = Date.now() - t0;
    expect(r.status).toBe("COMPLETED");
    expect(r.costUsd).toBeCloseTo(0.3, 9);
    expect(ms).toBeLessThan(300 + 1500);
    expect(await costOnRow(runId)).toBeCloseTo(0.3, 6);
  });

  // ── (6) regression: the exits that must not move (L4) ──
  describe("(6) the success and park exits keep today's final row value, returned cost and event counts; the live floor never exceeds the final value", () => {
    const snapshot = async (runId: string) => ({ row: await costOnRow(runId), maxFloor: Math.max(0, ...floorWrites), events: [...events.list].sort() });
    const expectSame = (s: { row: number; maxFloor: number; events: string[] }, row: number, evs: string[]) => {
      expect(s.row).toBeCloseTo(row, 6);
      expect(s.maxFloor).toBeLessThanOrEqual(row + 1e-9); // L4: the live base is never above today's final value
      expect(s.events).toEqual([...evs].sort());
    };

    it("single model success", async () => {
      const runId = await newRun();
      loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); p.govContext.onPaid?.(0.1); return okResult({ totalCostUsd: 0.2 }); });
      const r = await step(runId);
      expect(r.costUsd).toBeCloseTo(0.2, 9);
      expectSame(await snapshot(runId), 0.2, ["STEP_STARTED", "STEP_COMPLETED"]);
    });

    it("CASCADE: the cheap attempt is escalated, the strong one succeeds", async () => {
      await setAgent({ model: "claude-sonnet-5-5", modelMode: "CASCADE", modelModeConfig: { cheapModel: "cheap-x" } });
      const runId = await newRun();
      loopMock.mockImplementation(async (p: LoopParams) => {
        if (p.model === "cheap-x") { p.govContext.onPaid?.(0.01); return okResult({ finalContent: "I cannot answer that.", model: "cheap-x", provider: "ANTHROPIC", totalCostUsd: 0.01 }); }
        p.govContext.onPaid?.(0.05);
        return okResult({ model: p.model, provider: "ANTHROPIC", totalCostUsd: 0.05 });
      });
      const r = await step(runId);
      expect(r.costUsd).toBeCloseTo(0.06, 9);
      expectSame(await snapshot(runId), 0.06, ["STEP_STARTED", "STEP_COMPLETED"]);
    });

    it("COMPARE success", async () => {
      await setAgent({ modelMode: "COMPARE", modelModeConfig: { compareModels: ["m-a", "m-b"] } });
      const runId = await newRun();
      loopMock.mockImplementation(async (p: LoopParams) => {
        const c = p.model === "m-a" ? 0.08 : 0.03;
        p.govContext.onPaid?.(c);
        return okResult({ model: p.model, provider: "ANTHROPIC", totalCostUsd: c });
      });
      const r = await step(runId);
      expect(r.costUsd).toBeCloseTo(0.11, 9);
      expectSame(await snapshot(runId), 0.11, ["STEP_STARTED", "STEP_COMPLETED"]);
    });

    it("approval park", async () => {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const runId = await newRun();
      loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); p.govContext.onPaid?.(0.1); throw new ApprovalPauseInterrupt(runId, [randomUUID()], 0.2, []); });
      const r = await step(runId);
      expect(r.status).toBe("INTERRUPTED");
      expect(r.costUsd).toBeCloseTo(0.2, 9);
      const s = await snapshot(runId);
      expectSame(s, 0.2, ["STEP_STARTED"]);
      expect((await rowsOf(runId))[0].status).toBe("PENDING");
    });

    const checkpointOf = (cost: number) => ({ messages: [{ role: "user", content: "x" }, { role: "assistant", content: "y" }], turn: 1, toolUseMode: "native", costSoFarUsd: cost, systemPromptHash: "h", truncated: false });
    async function parkedRow(runId: string, cost: number) {
      process.env.EXACT_ACTION_APPROVAL = "true";
      const ap = await db.approval.create({ data: { id: randomUUID(), runId, type: "SPEND", status: "PENDING", description: "gate", tenantId: seed.tenantId, metadata: { toolName: "paid_x", input: {} } } });
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(cost) as never } });
        throw new ApprovalPauseInterrupt(runId, [ap.id], cost, []);
      });
      await step(runId);
      await db.approval.update({ where: { id: ap.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedAt: new Date() } });
      return ap;
    }

    it("re-park: a resumed step cut at a turn boundary goes back to its approval pause", async () => {
      const runId = await newRun();
      await parkedRow(runId, 0.4);
      events.list.length = 0;
      floorWrites.length = 0;
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        p.govContext.onPaid?.(0.1);
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(0.1) as never } });
        throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
      });
      const r = await step(runId);
      expect(r.status).toBe("INTERRUPTED");
      expect(r.costUsd).toBeCloseTo(0.1, 9);
      expectSame(await snapshot(runId), 0.5, ["STEP_STARTED"]);
      expect((await rowsOf(runId))[0].status).toBe("PENDING");
    });

    it("a resumed step that completes: row = paused leg + this leg", async () => {
      const runId = await newRun();
      await parkedRow(runId, 0.4);
      events.list.length = 0;
      floorWrites.length = 0;
      loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); return okResult({ totalCostUsd: 0.1 }); });
      const r = await step(runId);
      expect(r.costUsd).toBeCloseTo(0.1, 9);
      expectSame(await snapshot(runId), 0.5, ["STEP_STARTED", "STEP_COMPLETED"]);
    });

    it("a taken-over step (the dead worker's row) that completes: row = earlier legs + this leg; the returned cost carries the earlier legs", async () => {
      const runId = await newRun();
      const ap = await parkedRow(runId, 0.4);
      const { buildResumeClaimMarker } = await import("../../modules/pipeline/approval-resume");
      const [row] = await rowsOf(runId);
      await db.runStep.update({ where: { id: row.id, run: { tenantId: seed.tenantId } }, data: { status: "RUNNING", startedAt: new Date(), output: buildResumeClaimMarker(new Date(), "job-1#0", [ap.id], 0) as never } });
      events.list.length = 0;
      floorWrites.length = 0;
      loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); return okResult({ totalCostUsd: 0.1 }); });
      const r = await step(runId, "job-1#1", 1);
      expect(r.status).toBe("COMPLETED");
      expect(r.costUsd).toBeCloseTo(0.5, 9);
      expectSame(await snapshot(runId), 0.5, ["STEP_STARTED", "STEP_COMPLETED"]);
    });
  });

  // ── (9) a row that is no longer this worker's claim ──
  it("(9) the row was taken over meanwhile (startedAt changed): a later paid turn writes nothing to it", async () => {
    const runId = await newRun();
    let before = 0;
    let after = 0;
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      p.govContext.onPaid?.(0.1);
      before = await waitFor(() => costOnRow(runId), 0.1);
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { startedAt: new Date(0) } });
      p.govContext.onPaid?.(0.2);
      await sleep(150);
      after = await costOnRow(runId);
      return okResult({ totalCostUsd: 0.3 });
    });
    await step(runId);
    expect(before).toBeCloseTo(0.1, 6);
    expect(after).toBeCloseTo(0.1, 6);
  });

  // ── (7) another tenant ──
  it("(7) a floor write carrying ANOTHER tenant's id never touches the step", async () => {
    const { createStepCostTail } = await import("../../modules/pipeline/step-cost");
    const runId = await newRun();
    loopMock.mockImplementationOnce(async () => okResult({ totalCostUsd: 0.1 }));
    await step(runId);
    const [row] = await rowsOf(runId);
    const before = Number(row.costUsd);
    const tail = createStepCostTail({ runStepId: row.id, tenantId: other.tenantId, floorUsd: () => 9 });
    await inTenant(async () => { tail.schedule(); await tail.drain(); });
    expect(await costOnRow(runId)).toBeCloseTo(before, 9);
    const mine = createStepCostTail({ runStepId: row.id, tenantId: seed.tenantId, floorUsd: () => 9 });
    await inTenant(async () => { mine.schedule(); await mine.drain(); });
    expect(await costOnRow(runId)).toBeCloseTo(9, 6); // the same call with the right tenant does write (control)
  });

  // ── (8) a bad amount never lowers the floor ──
  it("(8) a negative / NaN / Infinity delta between paid turns never lowers the row; a bad floor figure writes nothing", async () => {
    const { createStepCostTail } = await import("../../modules/pipeline/step-cost");
    const runId = await newRun();
    let mid = 0;
    loopMock.mockImplementationOnce(async (p: LoopParams) => {
      p.govContext.onPaid?.(0.1);
      await waitFor(() => costOnRow(runId), 0.1);
      for (const bad of [-5, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, 0]) { p.govContext.onPaid?.(bad); await sleep(30); }
      mid = await costOnRow(runId);
      throw new Error("fail");
    });
    const r = await step(runId);
    expect(mid).toBeCloseTo(0.1, 6);
    expect(r.costUsd).toBeCloseTo(0.1, 9);
    expect(await costOnRow(runId)).toBeCloseTo(0.1, 6);

    const [row] = await rowsOf(runId);
    const figures = [0.3, Number.NaN, -1, Number.POSITIVE_INFINITY, 0.05];
    let i = 0;
    const tail = createStepCostTail({ runStepId: row.id, tenantId: seed.tenantId, floorUsd: () => figures[i++] });
    await inTenant(async () => { for (let k = 0; k < figures.length; k++) { tail.schedule(); await tail.drain(); } });
    expect(await costOnRow(runId)).toBeCloseTo(0.3, 6);
  });
});
