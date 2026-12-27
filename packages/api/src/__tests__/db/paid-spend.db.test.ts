/**
 * BRA-227 PR-3 — paid-call budget share, spend record and gates on a REAL Postgres, through the real executeTool.
 * Also under the restricted runtime role (`aicos_app`, row-level security) when TEST_RUNTIME_DATABASE_URL is set.
 * Skips unless TEST_DATABASE_URL is set (db-harness.ts). EXACT_ACTION_APPROVAL is switched on inside this file only.
 *
 *   1. two parallel paid steps of one run can never add up past the budget (the second one is refused)
 *   2. five parallel paid calls in one turn cannot exceed the remainder
 *   3. the per-run cap: the 10th call runs, the 11th is refused (real rows)
 *   4. tenant scope: another tenant's spend is not counted, nothing is written for another tenant's run
 *   5. the record: before the handler, append-only rows, no input content
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed, decider } from "./db-harness";

bindEnvToTestDb();
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
// PR-4a: the real per-minute map is empty and an unmapped paid tool is refused; this file's fake paid tool gets a limit that never bites
vi.mock("../../modules/approval/paid-spend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../modules/approval/paid-spend")>()),
  PAID_CALLS_PER_MINUTE: { paid_db_x: 1000 },
}));

const d = hasTestDb ? describe : describe.skip;

d("paid-call budget share on a real database", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let runId: string;
  let otherRunId: string;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let createPaidSpend: typeof import("../../modules/approval/paid-spend").createPaidSpend;
  let computeActionHash: typeof import("../../modules/approval/exact-action").computeActionHash;
  let stepA: string;
  let stepB: string;

  const handler = vi.fn();
  let estimateUsd = 0.6;
  const tool = {
    name: "paid_db_x",
    description: "paid",
    inputSchema: { type: "object", properties: { n: { type: "number" } } },
    meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => estimateUsd },
    handler: (i: unknown) => handler(i),
  };

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "pspend");
    other = await seedTenant(db, "pspend-o");
    runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    otherRunId = await seedRun(db, other, "RUNNING", "RUNNING");
    stepA = (await db.runStep.create({ data: { runId, stepIndex: 0, name: "a", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } })).id;
    stepB = (await db.runStep.create({ data: { runId, stepIndex: 0, name: "b", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } })).id;
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ createPaidSpend } = await import("../../modules/approval/paid-spend"));
    ({ computeActionHash } = await import("../../modules/approval/exact-action"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });
  beforeEach(async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    handler.mockReset();
    handler.mockResolvedValue({ ok: true });
    estimateUsd = 0.6;
    await db.activityLog.deleteMany({ where: { tenantId: { in: [seed.tenantId, other.tenantId] }, action: { startsWith: "tool.spend" } } });
    await db.approval.deleteMany({ where: { runId: { in: [runId, otherRunId] } } });
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
  });
  afterEach(() => { vi.unstubAllEnvs(); });

  const spendFor = (limitUsd: number | null, seedUsd = 0) =>
    createPaidSpend({ limitMicros: limitUsd === null ? null : Math.round(limitUsd * 1e6), seedMicros: Math.round(seedUsd * 1e6), loopLlmMicros: () => 0, onCharge: () => {} });

  async function grantFor(forRun: string, forSeed: Seed, input: unknown, est: number) {
    const actionHash = computeActionHash({ tenantId: forSeed.tenantId, runId: forRun, type: "SPEND", toolName: tool.name, input, amountUsd: est });
    await db.approval.create({
      data: {
        id: randomUUID(), runId: forRun, tenantId: forSeed.tenantId, type: "SPEND", status: "APPROVED", decidedBy: await decider(db, forSeed), description: "g",
        nonce: randomUUID(), actionHash, decidedAt: new Date(), expiresAt: new Date(Date.now() + 600_000),
      },
    });
  }
  const call = (input: unknown, spend: ReturnType<typeof spendFor>, runStepId = stepA) =>
    runWithTenant(seed.tenantId, () =>
      executeTool(tool.name, input, {
        runId, runStepId, companyId: seed.companyId, tenantId: seed.tenantId, autonomy: "AUTONOMOUS",
        extraTools: new Map([[tool.name, tool as never]]), spend, sequential: true, // PR-4a (A5)
      }),
    );
  const spendRows = (t = seed.tenantId, r = runId) => db.activityLog.findMany({ where: { tenantId: t, resourceId: r, action: "tool.spend" } });

  it("two parallel paid steps of one run (two loops, budget 1.00, 0.60 each): at most one runs, the total never passes the budget", async () => {
    await grantFor(runId, seed, { n: 1 }, 0.6);
    await grantFor(runId, seed, { n: 2 }, 0.6);
    const [r1, r2] = await Promise.all([call({ n: 1 }, spendFor(1), stepA), call({ n: 2 }, spendFor(1), stepB)]);
    expect([r1.status, r2.status].filter((s) => s === "COMPLETED")).toHaveLength(1);
    expect(handler).toHaveBeenCalledTimes(1);
    const rows = await spendRows();
    expect(rows).toHaveLength(1);
    expect(rows.reduce((a, r) => a + (r.details as { estimatedMicros: number }).estimatedMicros, 0)).toBeLessThanOrEqual(1_000_000);
  });

  it("the second parallel step still fits when the sum is exactly the budget (0.5 + 0.5 of 1.00)", async () => {
    estimateUsd = 0.5;
    await grantFor(runId, seed, { n: 1 }, 0.5);
    await grantFor(runId, seed, { n: 2 }, 0.5);
    const [r1, r2] = await Promise.all([call({ n: 1 }, spendFor(1), stepA), call({ n: 2 }, spendFor(1), stepB)]);
    expect(r1.status).toBe("COMPLETED");
    expect(r2.status).toBe("COMPLETED");
  });

  it("five parallel calls in ONE turn (one loop, 0.30 each, budget 1.00): at most three run", async () => {
    estimateUsd = 0.3;
    for (let n = 0; n < 5; n++) await grantFor(runId, seed, { n }, 0.3);
    const spend = spendFor(1);
    const res = await Promise.all(Array.from({ length: 5 }, (_, n) => call({ n }, spend)));
    expect(res.filter((r) => r.status === "COMPLETED")).toHaveLength(3);
    const rows = await spendRows();
    expect(rows.reduce((a, r) => a + (r.details as { estimatedMicros: number }).estimatedMicros, 0)).toBeLessThanOrEqual(1_000_000);
  });

  it("per-run cap: the 10th paid call runs, the 11th is refused (real rows); the refused one spends no grant", async () => {
    estimateUsd = 0.01;
    for (let n = 0; n < 11; n++) await grantFor(runId, seed, { n }, 0.01);
    const spend = spendFor(100);
    for (let n = 0; n < 10; n++) expect((await call({ n }, spend)).status, `call ${n + 1}`).toBe("COMPLETED");
    const eleventh = await call({ n: 10 }, spend);
    expect(eleventh.status).toBe("FAILED");
    expect(handler).toHaveBeenCalledTimes(10);
    expect(await spendRows()).toHaveLength(10);
    const unspent = await db.approval.count({ where: { runId, consumedAt: null } });
    expect(unspent).toBe(1);
  });

  it("budget boundary on the database: remaining exactly equal runs, one micro-dollar more is refused", async () => {
    estimateUsd = 0.5;
    await grantFor(runId, seed, { n: 1 }, 0.5);
    expect((await call({ n: 1 }, spendFor(0.5))).status).toBe("COMPLETED");
    await db.activityLog.deleteMany({ where: { tenantId: seed.tenantId, action: { startsWith: "tool.spend" } } });
    estimateUsd = 0.500001;
    await grantFor(runId, seed, { n: 2 }, 0.500001);
    expect((await call({ n: 2 }, spendFor(0.5))).status).toBe("FAILED");
  });

  it("tenant scope: another tenant's recorded spend is not counted against this run", async () => {
    await db.activityLog.create({
      data: { tenantId: other.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId, details: { estimatedMicros: 999_999_000 } as never },
    });
    await grantFor(runId, seed, { n: 1 }, 0.6);
    expect((await call({ n: 1 }, spendFor(1))).status).toBe("COMPLETED");
    await db.activityLog.deleteMany({ where: { tenantId: other.tenantId, action: "tool.spend" } });
  });

  it("tenant scope: a call for ANOTHER tenant's run is refused and writes no record for it", async () => {
    await grantFor(otherRunId, other, { n: 1 }, 0.6);
    const r = await runWithTenant(seed.tenantId, () =>
      executeTool(tool.name, { n: 1 }, {
        runId: otherRunId, runStepId: stepA, companyId: seed.companyId, tenantId: seed.tenantId, autonomy: "AUTONOMOUS",
        extraTools: new Map([[tool.name, tool as never]]), spend: spendFor(1),
      }),
    );
    expect(r.status).toBe("FAILED");
    expect(handler).not.toHaveBeenCalled();
    expect(await db.activityLog.count({ where: { action: { startsWith: "tool.spend" }, resourceId: otherRunId } })).toBe(0);
    expect(await db.approval.count({ where: { runId: otherRunId, consumedAt: { not: null } } })).toBe(0);
  });

  it("the record: spend row exists BEFORE the handler runs, result row after, no input content, tenant-owned", async () => {
    let rowsWhenHandlerRan = -1;
    handler.mockImplementation(async () => {
      rowsWhenHandlerRan = await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action: "tool.spend" } });
      return { ok: true };
    });
    await grantFor(runId, seed, { n: 7, note: "private-text-xyz" }, 0.6);
    expect((await call({ n: 7, note: "private-text-xyz" }, spendFor(1))).status).toBe("COMPLETED");
    expect(rowsWhenHandlerRan).toBe(1);
    const all = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: { startsWith: "tool.spend" } }, orderBy: { createdAt: "asc" } });
    expect(all.map((r) => r.action)).toEqual(["tool.spend", "tool.spend.result"]);
    expect(JSON.stringify(all)).not.toContain("private-text-xyz");
    expect(all[0].details).toMatchObject({ toolName: "paid_db_x", estimatedMicros: 600_000, paidBy: "platform", runStepId: stepA });
    expect(all[1].details).toMatchObject({ outcome: "completed", spendId: all[0].id });
  });

  it("r2 N2: reserveSpend re-reads the run status under the lock: PAUSED/CANCELLED at reserve time → refused, NO row", async () => {
    const { reserveSpend } = await import("../../modules/approval/paid-spend");
    const { prisma, tenantTx } = await import("../../lib/db");
    for (const status of ["PAUSED", "CANCELLED"] as const) {
      await db.run.update({ where: { id: runId }, data: { status } });
      const r = await runWithTenant(seed.tenantId, () =>
        reserveSpend({ db: prisma as never, tx: tenantTx as never }, { tenantId: seed.tenantId, runId, toolName: "x", approvalId: "a", estimateMicros: 1000, spend: spendFor(1) }),
      );
      expect(r.ok, status).toBe(false);
      expect(await spendRows()).toHaveLength(0);
    }
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const ok = await runWithTenant(seed.tenantId, () =>
      reserveSpend({ db: prisma as never, tx: tenantTx as never }, { tenantId: seed.tenantId, runId, toolName: "x", approvalId: "a", estimateMicros: 1000, spend: spendFor(1) }),
    );
    expect(ok.ok).toBe(true);
  });

  it("r2 N2: another tenant's run is not RUNNING for this tenant's reserve (refused, no row, no row for the other tenant)", async () => {
    const { reserveSpend } = await import("../../modules/approval/paid-spend");
    const { prisma, tenantTx } = await import("../../lib/db");
    const r = await runWithTenant(seed.tenantId, () =>
      reserveSpend({ db: prisma as never, tx: tenantTx as never }, { tenantId: seed.tenantId, runId: otherRunId, toolName: "x", approvalId: "a", estimateMicros: 1000, spend: spendFor(1) }),
    );
    expect(r.ok).toBe(false);
    expect(await db.activityLog.count({ where: { action: "tool.spend", resourceId: otherRunId } })).toBe(0);
  });

  it("r3 M5(b): another tenant's completed steps never change this tenant's seed (same-shaped query for a run of the other tenant)", async () => {
    const { loadSpendBudget } = await import("../../modules/approval/paid-spend");
    const { prisma } = await import("../../lib/db");
    const otherStep = await db.runStep.create({ data: { runId: otherRunId, stepIndex: 0, name: "o", status: "COMPLETED", reasoning: "", input: {} as never, costUsd: "5.000000" as never, startedAt: new Date() } });
    try {
      const run = { budgetUsd: 10, jobBudget: null, costUsd: 0 };
      // tenant A asking about tenant B's run: the tenant condition must hide B's 5.00 (without it the seed would be 5.00)
      const b = await runWithTenant(seed.tenantId, () => loadSpendBudget(prisma as never, { tenantId: seed.tenantId, runId: otherRunId, run, priorCostUsd: 0 }));
      expect(b.seedMicros).toBe(0);
      // and for its own tenant the same row IS counted
      const own = await runWithTenant(other.tenantId, () => loadSpendBudget(prisma as never, { tenantId: other.tenantId, runId: otherRunId, run, priorCostUsd: 0 }));
      expect(own.seedMicros).toBe(5_000_000);
    } finally {
      await db.runStep.delete({ where: { id: otherStep.id } });
    }
  });

  it("BRA-335 counts every attempt and the current step once, including a higher live write", async () => {
    const { loadSpendBudget, remainingBudgetMicros } = await import("../../modules/approval/paid-spend");
    const { prisma } = await import("../../lib/db");
    const id = await seedRun(db, seed, "RUNNING", "RUNNING");
    const add = (status: "COMPLETED" | "PENDING" | "RUNNING" | "FAILED" | "ROLLED_BACK", costUsd: number | null) =>
      db.runStep.create({ data: { runId: id, stepIndex: 0, name: "retry", status, reasoning: "budget fixture",
        input: {}, costUsd, startedAt: new Date() } });
    await add("COMPLETED", 0.1);
    await add("FAILED", 0.2);
    await add("ROLLED_BACK", 0.05);
    await add("PENDING", 0.15);
    await add("FAILED", null);
    await add("RUNNING", 0.08);
    const active = await add("RUNNING", 0.12);
    const budget = (priorCostUsd: number, costUsd = 0, currentStepId = active.id) =>
      runWithTenant(seed.tenantId, () => loadSpendBudget(prisma as never, {
        runId: id, tenantId: seed.tenantId, currentStep: { id: currentStepId, startedAt: active.startedAt },
        priorCostUsd, run: { budgetUsd: 1, jobBudget: null, costUsd },
      }));
    expect(await budget(0.12)).toEqual({ limitMicros: 1_000_000, seedMicros: 700_000 });
    expect((await budget(0.1)).seedMicros).toBe(700_000);
    expect((await budget(0.15)).seedMicros).toBe(730_000);
    const stored = await budget(0.12, 0.8);
    expect(stored.seedMicros).toBe(800_000);
    expect(remainingBudgetMicros(stored.limitMicros!, stored.seedMicros, 100_000)).toBe(100_000);
    expect((await budget(0.12, 0, "missing")).limitMicros).toBeNull();
    // A takeover reuses the same step id and RUNNING status.
    await db.runStep.update({ where: { id: active.id }, data: { startedAt: new Date(active.startedAt!.getTime() + 1000) } });
    expect((await budget(0.12)).limitMicros).toBeNull();
    await db.runStep.update({ where: { id: active.id }, data: { startedAt: active.startedAt } });
    await add("FAILED", -0.01);
    expect((await budget(0.12)).limitMicros).toBeNull();
  });

  it("BRA-335 refuses a completed step without a cost even alongside readable rows", async () => {
    const { loadSpendBudget } = await import("../../modules/approval/paid-spend");
    const { prisma } = await import("../../lib/db");
    const id = await seedRun(db, seed, "RUNNING", "RUNNING");
    for (const costUsd of [0.1, null]) {
      await db.runStep.create({ data: { runId: id, stepIndex: 0, name: "step", status: "COMPLETED",
        reasoning: "budget fixture", input: {}, costUsd, startedAt: new Date() } });
    }
    const b = await runWithTenant(seed.tenantId, () => loadSpendBudget(prisma as never, {
      runId: id, tenantId: seed.tenantId, priorCostUsd: 0, run: { budgetUsd: 1, jobBudget: null, costUsd: 0 },
    }));
    expect(b.limitMicros).toBeNull();
  });

  it("r3 M6: FOR SHARE is what makes reserve wait for a cancel that is writing (removing it turns this red)", async () => {
    const { reserveSpend } = await import("../../modules/approval/paid-spend");
    const { prisma, tenantTx } = await import("../../lib/db");
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let locked!: () => void;
    const lockedP = new Promise<void>((r) => { locked = r; });
    // connection A: a cancel that has written but not yet committed
    const holder = db.$transaction(async (tx) => {
      await tx.run.update({ where: { id: runId }, data: { status: "CANCELLED" } });
      locked();
      await gate;
    }, { timeout: 20_000 });
    await lockedP;
    const reservation = runWithTenant(seed.tenantId, () =>
      reserveSpend({ db: prisma as never, tx: tenantTx as never }, { tenantId: seed.tenantId, runId, toolName: "x", approvalId: "a", estimateMicros: 1000, spend: spendFor(1) }),
    );
    const early = await Promise.race([reservation.then(() => "done"), new Promise((r) => setTimeout(() => r("waiting"), 600))]);
    expect(early).toBe("waiting"); // blocked behind the uncommitted cancel (a plain SELECT would have read RUNNING and gone on)
    release();
    await holder;
    const r = await reservation;
    expect(r.ok).toBe(false);
    expect(await spendRows()).toHaveLength(0);
  });

  it("r2 N5: the reserve transaction really runs at READ COMMITTED", async () => {
    const { reserveSpend } = await import("../../modules/approval/paid-spend");
    const { prisma, tenantTx } = await import("../../lib/db");
    let level = "";
    const probing = (fn: (tx: never) => Promise<unknown>, opts?: unknown) =>
      tenantTx(async (tx) => {
        const rows = (await tx.$queryRaw`SHOW transaction_isolation`) as Array<{ transaction_isolation: string }>;
        level = rows[0].transaction_isolation;
        return fn(tx as never);
      }, opts as never);
    await runWithTenant(seed.tenantId, () =>
      reserveSpend({ db: prisma as never, tx: probing as never }, { tenantId: seed.tenantId, runId, toolName: "x", approvalId: "a", estimateMicros: 1000, spend: spendFor(1) }),
    );
    expect(level).toBe("read committed");
  });

  it("r2 N3: the approved-call replay of a paid tool whose gate refuses reports NOT_RUN ('not run'), keeps the grant, handler never runs", async () => {
    const { runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls");
    const { approvalPauseText } = await import("../../modules/agent/approval-pause");
    const approvalId = randomUUID();
    await db.approval.create({
      data: {
        id: approvalId, runId, tenantId: seed.tenantId, type: "SPEND", status: "APPROVED", decidedBy: await decider(db, seed), description: "g", decidedAt: new Date(),
        nonce: randomUUID(), actionHash: computeActionHash({ tenantId: seed.tenantId, runId, type: "SPEND", toolName: tool.name, input: { n: 1 }, amountUsd: 0.6 }),
        expiresAt: new Date(Date.now() + 600_000), metadata: { toolName: tool.name, input: { n: 1 } } as never,
      },
    });
    const messages = [{ role: "tool" as const, toolCallId: "t1", content: JSON.stringify({ error: approvalPauseText(approvalId) }) }];
    const out = await runWithTenant(seed.tenantId, () =>
      runApprovedPausedCalls({
        runId, runStepId: stepA, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS", allowedToolNames: [tool.name],
        messages: messages as never, approvalIds: [approvalId], extraTools: new Map([[tool.name, tool as never]]),
      } as never),
    );
    expect(out.outcomes[0].state).toBe("NOT_RUN");
    expect(out.messages[0].content).toContain("not run");
    expect(out.messages[0].content).not.toContain("and failed");
    // this replay had no budget share (wired in PR-4): permanent, so no replayable marker is left for every later resume (r3 M3)
    expect(out.messages[0].content).not.toContain("replayableApprovalId");
    expect(handler).not.toHaveBeenCalled();
    expect(await db.approval.count({ where: { id: approvalId, consumedAt: null } })).toBe(1);
  });

  it("a run that is no longer RUNNING (PAUSED) refuses the call and spends no grant", async () => {
    await grantFor(runId, seed, { n: 1 }, 0.6);
    await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } });
    expect((await call({ n: 1 }, spendFor(1))).status).toBe("FAILED");
    expect(handler).not.toHaveBeenCalled();
    expect(await db.approval.count({ where: { runId, consumedAt: { not: null } } })).toBe(0);
  });
});
