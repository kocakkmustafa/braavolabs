/**
 * BRA-335 PR-2 r2 (teyit #432). Real Postgres; only the agent loop is scripted (it reports its paid amounts through `govContext.onPaid`).
 *  V1  a step row never goes DOWN at an exit: an approval park, a re-park and a superseded close write max(the exit's own figure, the live
 *      base). Matters when a CASCADE step's cheap attempt paid before the strong attempt parked (the exit figure holds the strong loop only).
 *      The amount an exit RETURNS (what the runner adds to the run total) is NOT changed by this PR.
 *  V2  the live base of a RESUMED / TAKEN-OVER step holds its earlier legs (priorCostUsd) and the replayed paid call (replayUsd()).
 *  V3  a row without ownership information (startedAt empty) gets no live write at all.
 *  V4  the warn line of a failed write carries the error NAME and the error CODE (a fixed code such as P2024), never its message.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { Prisma, type PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { PARK_WAIT } from "../../modules/pipeline/approval-resume";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed, decider } from "./db-harness";

bindEnvToTestDb();

const loopMock = vi.hoisted(() => vi.fn());
const LIMITS = vi.hoisted(() => ({}) as Record<string, number>);
const events = vi.hoisted(() => ({ list: [] as string[] }));
vi.mock("../../modules/agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => loopMock(...a) };
});
vi.mock("../../modules/approval/paid-spend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/approval/paid-spend")>();
  return { ...actual, PAID_CALLS_PER_MINUTE: LIMITS };
});
vi.mock("../../lib/runEvents", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../lib/runEvents")>();
  return { ...actual, publishRunEvent: async (runId: string, ev: { type: string }) => { events.list.push(ev.type); return actual.publishRunEvent(runId, ev as never); } };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));
const connectorTools = vi.hoisted(() => ({ list: [] as unknown[] }));
vi.mock("../../modules/marketplace/dynamic-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/marketplace/dynamic-tools")>();
  return { ...actual, listConnectorToolsForTenant: async () => connectorTools.list };
});

const d = hasTestDb ? describe : describe.skip;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
type LoopParams = { model?: string; userMessage: string; govContext: Record<string, unknown> & { onPaid?: (d: number) => unknown; runStepId: string } };
const okResult = (extra: Record<string, unknown>) => ({ finalContent: "ok", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0, ...extra });
const PAID_USD = 0.3;

d("BRA-335 PR-2 r2: the step row never goes down; resumed/taken-over base; ownership; log code", () => {
  let db: PrismaClient;
  let seed: Seed;
  let agentId: string;
  let prisma: typeof import("../../lib/db").prisma;
  let executeStep: typeof import("../../modules/pipeline/executor").executeStep;
  let ApprovalPauseInterrupt: typeof import("../../modules/agent/claude").ApprovalPauseInterrupt;
  let HandoffInterrupt: typeof import("../../modules/agent/claude").HandoffInterrupt;
  let pausedStepsCostSeed: typeof import("../../modules/pipeline/approval-resume").pausedStepsCostSeed;
  let createPaidSpend: typeof import("../../modules/approval/paid-spend").createPaidSpend;
  let executeToolFn: typeof import("../../modules/agent/tool-executor").executeTool;
  const STEP = { name: "buy", agentRole: "buyer", order: 0 };
  const handler = vi.fn();
  const tool = {
    name: "paid_r2", description: "paid tool (test)", inputSchema: { type: "object", properties: { q: { type: "string" } } },
    meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => PAID_USD },
    handler: (...a: unknown[]) => handler(...a),
  };
  const step = async (runId: string, workerId?: string, gen?: number) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, () =>
      workerId ? executeStep(runId, STEP, 0, {}, new Map(), { workerId, ...(gen !== undefined ? { recoveryGeneration: gen } : {}) }) : executeStep(runId, STEP, 0, {}),
    );
  };
  const rowsOf = (runId: string) => db.runStep.findMany({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } }, orderBy: { createdAt: "asc" } });
  const costOf = async (runId: string, status?: string) => Number((await rowsOf(runId)).find((r) => !status || r.status === status)?.costUsd ?? 0);
  const setAgent = (data: Record<string, unknown>) => db.agent.update({ where: { id: agentId }, data: { modelMode: "DIRECT", modelModeConfig: Prisma.DbNull, model: "claude-sonnet-5-5", ...data } as never });
  const cascade = () => setAgent({ modelMode: "CASCADE", modelModeConfig: { cheapModel: "cheap-x" } });
  const waitFor = async (read: () => Promise<number>, want: number, ms = 2000) => {
    const t0 = Date.now();
    let v = await read();
    while (Math.abs(v - want) > 1e-6 && Date.now() - t0 < ms) { await sleep(20); v = await read(); }
    return v;
  };
  const newRun = async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { budgetUsd: 5 } });
    return runId;
  };
  const MESSAGES = [
    { role: "user", content: "buy something" },
    { role: "assistant", content: "buying", toolCalls: [{ id: "c1", name: "paid_x", argumentsJson: '{"q":"a"}' }] },
    { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: "Action paused — waiting for spend approval (approval id AP)" }) },
  ];
  const checkpointOf = (cost: number) => ({ messages: MESSAGES, turn: 1, toolUseMode: "native", costSoFarUsd: cost, systemPromptHash: "h", truncated: false });
  const mkApproval = (runId: string) =>
    db.approval.create({ data: { id: randomUUID(), runId, type: "SPEND", status: "PENDING", description: "gate", tenantId: seed.tenantId, metadata: { toolName: "paid_x", input: { q: "a" } } } });
  const approve = async (id: string) => db.approval.update({ where: { id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
  /** CASCADE loop script: the cheap attempt pays `cheap` and is escalated; the strong attempt pays `strong` and then runs `strongEnd`. */
  const cascadeLoop = (cheap: number, strong: number, strongEnd: (p: LoopParams) => Promise<unknown>) =>
    loopMock.mockImplementation(async (p: LoopParams) => {
      if (p.model === "cheap-x") { p.govContext.onPaid?.(cheap); return okResult({ finalContent: "I cannot answer that.", model: "cheap-x", provider: "ANTHROPIC", totalCostUsd: cheap }); }
      p.govContext.onPaid?.(strong);
      return strongEnd(p);
    });
  const parkEnd = (runId: string, apId: string, cost: number) => async (p: LoopParams) => {
    await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(cost) as never } });
    throw new ApprovalPauseInterrupt(runId, [apId], cost, []);
  };

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "live335r2");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: seed.companyId, name: "Buyer", role: "buyer", systemPrompt: "sys", tools: ["paid_r2"], autonomy: "AUTONOMOUS" } });
    ({ prisma } = await import("../../lib/db"));
    ({ executeStep } = await import("../../modules/pipeline/executor"));
    ({ ApprovalPauseInterrupt, HandoffInterrupt } = await import("../../modules/agent/claude"));
    ({ pausedStepsCostSeed } = await import("../../modules/pipeline/approval-resume"));
    ({ createPaidSpend } = await import("../../modules/approval/paid-spend"));
    ({ executeTool: executeToolFn } = await import("../../modules/agent/tool-executor"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(async () => {
    loopMock.mockReset();
    handler.mockReset();
    handler.mockResolvedValue({ ok: true });
    events.list.length = 0;
    vi.mocked((await import("../../services/push")).notifyTenantUsers).mockResolvedValue(undefined); // restoreAllMocks of the previous test resets it
    PARK_WAIT.maxMs = 150;
    PARK_WAIT.pollMs = 25;
    process.env.EXACT_ACTION_APPROVAL = "true";
    connectorTools.list = [];
    for (const k of Object.keys(LIMITS)) delete LIMITS[k];
    LIMITS.paid_r2 = 5;
    await setAgent({});
  });
  afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; connectorTools.list = []; vi.restoreAllMocks(); });

  // ── V1 ──
  describe("V1: park / re-park / superseded never lower the row (CASCADE: cheap 0.03 + strong 0.05)", () => {
    it("(a) approval park: the row after the park holds cheap + strong; the returned leg cost is the strong loop's, as before", async () => {
      await cascade();
      const runId = await newRun();
      const ap = await mkApproval(runId);
      cascadeLoop(0.03, 0.05, parkEnd(runId, ap.id, 0.05));
      const r = await step(runId);
      expect(r.status).toBe("INTERRUPTED");
      expect(r.costUsd).toBeCloseTo(0.05, 9); // unchanged: PR-3 builds the run total from the rows
      const [row] = await rowsOf(runId);
      expect(row.status).toBe("PENDING");
      expect(Number(row.costUsd)).toBeCloseTo(0.08, 6);
    });

    it("(b) the same step approved and resumed: the finished row counts the first leg's cheap attempt exactly once; the runner's resume seed counts it once; the run total never counts it twice", async () => {
      await cascade();
      const runId = await newRun();
      const ap = await mkApproval(runId);
      cascadeLoop(0.03, 0.05, parkEnd(runId, ap.id, 0.05));
      const first = await step(runId);
      await approve(ap.id);
      const seedAtResume = pausedStepsCostSeed(await rowsOf(runId)); // what the runner seeds the resumed pass with
      loopMock.mockReset();
      let leg2Paid = 0;
      cascadeLoop(0.02, 0.04, async (p) => { leg2Paid += 0.04; return okResult({ model: p.model, provider: "ANTHROPIC", totalCostUsd: 0.04 }); });
      loopMock.mockImplementation(async (p: LoopParams) => {
        if (p.model === "cheap-x") { leg2Paid += 0.02; p.govContext.onPaid?.(0.02); return okResult({ finalContent: "I cannot answer that.", model: "cheap-x", provider: "ANTHROPIC", totalCostUsd: 0.02 }); }
        leg2Paid += 0.04;
        p.govContext.onPaid?.(0.04);
        return okResult({ model: p.model, provider: "ANTHROPIC", totalCostUsd: 0.04 });
      });
      const second = await step(runId);
      expect(second.status).toBe("COMPLETED");
      expect(seedAtResume).toBeCloseTo(0.08, 6); // the first leg's cheap 0.03 once, its strong 0.05 once
      const rows = await rowsOf(runId);
      expect(rows).toHaveLength(1);
      expect(Number(rows[0].costUsd)).toBeCloseTo(0.08 + leg2Paid, 6);
      // run total of the resumed pass = seed + the resumed leg's returned cost (what the runner adds): the first leg's cheap is in the seed ONLY
      expect(seedAtResume + second.costUsd).toBeCloseTo(0.08 + leg2Paid, 6);
      expect(first.costUsd).toBeCloseTo(0.05, 9);
    });

    it("(c) re-park of the resumed CASCADE step: the row holds every leg (0.08 + 0.02 + 0.04); the returned leg cost is the strong loop's, as before", async () => {
      await cascade();
      const runId = await newRun();
      const ap = await mkApproval(runId);
      cascadeLoop(0.03, 0.05, parkEnd(runId, ap.id, 0.05));
      await step(runId);
      await approve(ap.id);
      loopMock.mockReset();
      cascadeLoop(0.02, 0.04, async (p) => {
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(0.04) as never } });
        throw new HandoffInterrupt(runId, "PAUSED", null, 0.04);
      });
      const cut = await step(runId);
      expect(cut.status).toBe("INTERRUPTED");
      expect(cut.costUsd).toBeCloseTo(0.04, 9);
      const [row] = await rowsOf(runId);
      expect(row.status).toBe("PENDING");
      expect(Number(row.costUsd)).toBeCloseTo(0.14, 6);
    });

    it("(c) superseded close (a newer row of the step exists when this one parks): the closed row holds cheap + strong; the returned cost is unchanged", async () => {
      await cascade();
      const runId = await newRun();
      const ap = await mkApproval(runId);
      cascadeLoop(0.03, 0.05, async (p) => {
        await db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "buy", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date(), createdAt: new Date(Date.now() + 5000) } });
        return parkEnd(runId, ap.id, 0.05)(p);
      });
      const r = await step(runId);
      expect(r.status).toBe("INTERRUPTED");
      expect(r.costUsd).toBeCloseTo(0.05, 9);
      const closed = (await rowsOf(runId)).find((x) => x.status === "FAILED");
      expect(Number(closed?.costUsd)).toBeCloseTo(0.08, 6);
    });

    it("(d) no cheap attempt (one model): park, superseded close and the re-park keep today's row, returned cost and event counts", async () => {
      const runId = await newRun();
      const ap = await mkApproval(runId);
      loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); p.govContext.onPaid?.(0.1); return parkEnd(runId, ap.id, 0.2)(p); });
      const r = await step(runId);
      expect(r.costUsd).toBeCloseTo(0.2, 9);
      expect(Number(((await rowsOf(runId))[0]).costUsd)).toBeCloseTo(0.2, 6);
      expect(events.list).toEqual(["STEP_STARTED"]);
      await approve(ap.id);
      events.list.length = 0;
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        p.govContext.onPaid?.(0.1);
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: checkpointOf(0.1) as never } });
        throw new HandoffInterrupt(runId, "PAUSED", null, 0.1);
      });
      const cut = await step(runId);
      expect(cut.costUsd).toBeCloseTo(0.1, 9);
      expect(Number(((await rowsOf(runId))[0]).costUsd)).toBeCloseTo(0.3, 6);
      expect(events.list).toEqual(["STEP_STARTED"]);
      const run2 = await newRun();
      const ap2 = await mkApproval(run2);
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        p.govContext.onPaid?.(0.1);
        await db.runStep.create({ data: { runId: run2, agentId, stepIndex: 0, name: "buy", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date(), createdAt: new Date(Date.now() + 5000) } });
        return parkEnd(run2, ap2.id, 0.1)(p);
      });
      const sup = await step(run2);
      expect(sup.costUsd).toBeCloseTo(0.1, 9);
      expect(Number((await rowsOf(run2)).find((x) => x.status === "FAILED")?.costUsd)).toBeCloseTo(0.1, 6);
    });
  });

  // ── V2 ──
  describe("V2: the live base of a resumed / taken-over step holds the earlier legs and the replayed paid call", () => {
    async function parkedAt(cost: number) {
      const runId = await newRun();
      const ap = await mkApproval(runId);
      loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(cost); return parkEnd(runId, ap.id, cost)(p); });
      await step(runId);
      await approve(ap.id);
      loopMock.mockReset();
      return { runId, ap };
    }
    const payThenRead = (paid: number, want: number, out: { seen: number }, runIdOf: () => string) =>
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        p.govContext.onPaid?.(paid);
        out.seen = await waitFor(() => costOf(runIdOf()), want, 1500);
        return okResult({ totalCostUsd: paid });
      });

    it("BRA-316: a takeover between dispatches stops this loop and preserves the replacement row", async () => {
      const { runId } = await parkedAt(0.4);
      const replacement = new Date(Date.now() + 60_000);
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        const check = p.govContext.assertResumeClaim as () => Promise<void>;
        await check();
        await db.runStep.update({
          where: { id: p.govContext.runStepId, run: { tenantId: seed.tenantId } },
          data: { startedAt: replacement },
        });
        p.govContext.onPaid?.(0.2);
        await check();
        throw new Error("continued after takeover");
      });
      const result = await step(runId);
      expect(result).toMatchObject({ status: "INTERRUPTED", lostOwnership: true, costUsd: 0.2 });
      const [winner] = await rowsOf(runId);
      expect(winner).toMatchObject({ status: "RUNNING", startedAt: replacement });
      expect(Number(winner.costUsd)).toBeCloseTo(0.4, 6);
    });

    it("(a) a RESUMED step that paid 0.40 earlier: while it runs the row = 0.40 + the leg's 0.45 = 0.85 (never 0.45)", async () => {
      const { runId } = await parkedAt(0.4);
      const out = { seen: 0 };
      payThenRead(0.45, 0.85, out, () => runId);
      const r = await step(runId);
      expect(r.status).toBe("COMPLETED");
      expect(out.seen).toBeCloseTo(0.85, 6);
    });

    it("(c) a TAKEN-OVER step (the dead worker's row) that paid 0.40 earlier: while it runs the row = 0.85", async () => {
      const { runId, ap } = await parkedAt(0.4);
      const { buildResumeClaimMarker } = await import("../../modules/pipeline/approval-resume");
      const [row] = await rowsOf(runId);
      await db.runStep.update({ where: { id: row.id, run: { tenantId: seed.tenantId } }, data: { status: "RUNNING", startedAt: new Date(), output: buildResumeClaimMarker(new Date(), "job-1#0", [ap.id], 0) as never } });
      const out = { seen: 0 };
      payThenRead(0.45, 0.85, out, () => runId);
      const r = await step(runId, "job-1#1", 1);
      expect(r.status).toBe("COMPLETED");
      expect(out.seen).toBeCloseTo(0.85, 6);
    });

    it("(b) a resumed step whose approved paid call was REPLAYED (0.30): while it runs the row = 0.40 + 0.30 + the leg's 0.10 = 0.80 (never 0.50)", async () => {
      connectorTools.list = [tool];
      const runId = await newRun();
      let approvalId = "";
      loopMock.mockImplementationOnce(async (p: LoopParams) => {
        const sb = p.govContext.spendBudget as { limitMicros: number | null; seedMicros: number };
        const spend = createPaidSpend({ limitMicros: sb.limitMicros, seedMicros: sb.seedMicros, loopLlmMicros: () => 0, onCharge: () => {} });
        const res = await executeToolFn("paid_r2", { q: "a" }, { ...(p.govContext as never), spend, extraTools: new Map([[tool.name, tool as never]]) });
        approvalId = res.approvalId as string;
        const messages = [
          { role: "user", content: p.userMessage },
          { role: "assistant", content: "calling", toolCalls: [{ id: "c1", name: "paid_r2", argumentsJson: '{"q":"a"}' }] },
          { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(approvalId) }) },
        ];
        await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: { messages, turn: 1, toolUseMode: "native", costSoFarUsd: 0.4, systemPromptHash: "h", truncated: false } as never } });
        throw new ApprovalPauseInterrupt(runId, [approvalId], 0.4, []);
      });
      await step(runId);
      await approve(approvalId);
      await db.run.update({ where: { id: runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
      loopMock.mockReset();
      const out = { seen: 0 };
      payThenRead(0.1, 0.8, out, () => runId);
      const r = await step(runId);
      expect(handler).toHaveBeenCalledTimes(1);
      expect(r.status).toBe("COMPLETED");
      expect(out.seen).toBeCloseTo(0.8, 6);
    });
  });

  // ── W1 (r3) ──
  it("W1: a hand-over that lands between this worker's claim and its re-read of the row: the old worker's live writes do NOT reach the row (the key is the value ITS claim wrote)", async () => {
    const runId = await newRun();
    const ap = await mkApproval(runId);
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.4); return parkEnd(runId, ap.id, 0.4)(p); });
    await step(runId);
    await approve(ap.id);
    loopMock.mockReset();
    // the new owner's start time lands right after the claim and before the executor re-reads the row (crash recovery renews startedAt)
    const real = prisma.runStep.findUniqueOrThrow.bind(prisma.runStep);
    vi.spyOn(prisma.runStep, "findUniqueOrThrow").mockImplementation((async (args: never) => {
      const [row] = await rowsOf(runId);
      await db.runStep.update({ where: { id: row.id, run: { tenantId: seed.tenantId } }, data: { startedAt: new Date(Date.now() + 60_000) } });
      return real(args);
    }) as never);
    const r = await step(runId);
    expect(r).toMatchObject({ status: "INTERRUPTED", lostOwnership: true, costUsd: 0 });
    expect(loopMock).not.toHaveBeenCalled();
    const [winner] = await rowsOf(runId);
    expect(winner.status).toBe("RUNNING");
    expect(Number(winner.costUsd)).toBeCloseTo(0.4, 6);
  });

  // ── V3 ──
  it("V3: a row without ownership information (claim startedAt empty/null) gets NO live write at all", async () => {
    const { createStepCostTail } = await import("../../modules/pipeline/step-cost");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const runId = await newRun();
    loopMock.mockImplementationOnce(async () => okResult({ totalCostUsd: 0.1 }));
    const r = await step(runId);
    expect(r.status).toBe("COMPLETED");
    const [row] = await rowsOf(runId);
    // a row that is not RUNNING cannot match a claim anyway: make it RUNNING with a start time so ONLY the missing claim can stop the write
    await db.runStep.update({ where: { id: row.id, run: { tenantId: seed.tenantId } }, data: { status: "RUNNING", startedAt: new Date(), costUsd: 0.1 } });
    const tail = createStepCostTail({ runStepId: row.id, tenantId: seed.tenantId, floorUsd: () => 9, claimStartedAt: null });
    await runWithTenant(seed.tenantId, async () => { tail.schedule(); await tail.drain(); });
    expect(await costOf(runId)).toBeCloseTo(0.1, 6);
  });

  // ── V4 ──
  it("V4: a failed write logs the error NAME and the error CODE (e.g. P2024); never the message or query values", async () => {
    const { logger } = await import("../../lib/logger");
    const warn = vi.spyOn(logger, "warn");
    const real = prisma.runStep.updateMany.bind(prisma.runStep);
    vi.spyOn(prisma.runStep, "updateMany").mockImplementation(((args: { where?: { OR?: unknown } }) =>
      args?.where?.OR ? Promise.reject(Object.assign(new Error("boom-secret-sql-text"), { name: "PrismaClientKnownRequestError", code: "P2024" })) : real(args as never)) as never);
    const runId = await newRun();
    loopMock.mockImplementationOnce(async (p: LoopParams) => { p.govContext.onPaid?.(0.1); await sleep(100); return okResult({ totalCostUsd: 0.1 }); });
    await step(runId);
    const lines = warn.mock.calls.filter((c) => /floor write failed/.test(String(c[1] ?? "")));
    expect(lines.length).toBeGreaterThanOrEqual(1);
    const payload = lines[0][0] as { errName?: string; errCode?: string };
    expect(payload.errName).toBe("PrismaClientKnownRequestError");
    expect(payload.errCode).toBe("P2024");
    expect(JSON.stringify(lines)).not.toContain("boom-secret-sql-text");
  });
});
