/**
 * BRA-227 PR-3 — paid-call budget share, spend record and run-time gates through the REAL executeTool.
 * The paid tool is a request-scoped test tool (extraTools) carrying meta.estimateCostUsd: the four real paid tools
 * are wired in PR-4 and stay refused here (tool-executor-paid-refusal.test.ts).
 *
 * P1 flag off → nothing new runs. Flag on → state / budget / cap gates BEFORE the grant is spent, a spend row BEFORE the
 * handler, a result row after, charge into the loop ledger.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Who may still decide is not the matter here: decider-right.test.ts and db/approver-right-lost.db.test.ts.
vi.mock("../../approval/decider-right", async (original) => ({ ...await original<typeof import("../../approval/decider-right")>(), deciderStands: async () => true }));

const order: string[] = [];
const approvalCreate = vi.hoisted(() => vi.fn());
const approvalFindMany = vi.hoisted(() => vi.fn());
const approvalUpdateMany = vi.hoisted(() => vi.fn());
const approvalFindFirst = vi.hoisted(() => vi.fn()); // PR-4a: the pending-card lookup (A6)
const activityLogCreate = vi.hoisted(() => vi.fn());
const activityLogFindMany = vi.hoisted(() => vi.fn());
const runFindFirst = vi.hoisted(() => vi.fn());
const toolCallCreate = vi.hoisted(() => vi.fn());
const toolCallCount = vi.hoisted(() => vi.fn());
const txExec = vi.hoisted(() => vi.fn());
const transaction = vi.hoisted(() => vi.fn());
const txQuery = vi.hoisted(() => vi.fn()); // the status re-read under the run lock (FOR SHARE)
const txOptions = vi.hoisted(() => vi.fn());

vi.mock("../../approval/grant-clock", () => ({ grantClock: async () => new Date() }));
vi.mock("../../../lib/db", () => {
  const activityLog = {
    create: (...a: unknown[]) => activityLogCreate(...a),
    findMany: (...a: unknown[]) => activityLogFindMany(...a),
  };
  return {
    prisma: {
      approval: {
        create: (...a: unknown[]) => approvalCreate(...a),
        findMany: (...a: unknown[]) => approvalFindMany(...a),
        updateMany: (...a: unknown[]) => approvalUpdateMany(...a),
        findFirst: (...a: unknown[]) => approvalFindFirst(...a),
      },
      runStep: { findFirst: async () => ({ stepIndex: 0 }), findMany: async () => [{ id: "step-1" }] }, // ONY-07: a card belongs to its step
      run: { findFirst: (...a: unknown[]) => runFindFirst(...a), updateMany: async () => ({ count: 1 }) },
      activityLog,
      toolCall: { create: (...a: unknown[]) => toolCallCreate(...a), count: (...a: unknown[]) => toolCallCount(...a) },
      company: { findFirst: vi.fn() },
    },
    // multi-statement unit (RLS-bound in production): the run lock + read + reserve row
    // PR-4a: the grant is spent inside the same transaction, and a paid card is opened under a lock: the unit carries `approval` too
    tenantTx: (fn: (tx: unknown) => unknown, opts?: unknown) => {
      txOptions(opts);
      const approval = { findMany: (...a: unknown[]) => approvalFindMany(...a), updateMany: (...a: unknown[]) => approvalUpdateMany(...a), findFirst: (...a: unknown[]) => approvalFindFirst(...a), create: (...a: unknown[]) => approvalCreate(...a) };
      return transaction(fn, { $executeRaw: txExec, $queryRaw: txQuery, activityLog, approval,
        run: { findFirst: (...a: unknown[]) => runFindFirst(...a), updateMany: async () => ({ count: 1 }) } });
    },
  };
});
// PR-4a: the real per-minute map is empty and an unmapped paid tool is refused; the fake paid tools of this file get a limit that never bites
vi.mock("../../approval/paid-spend", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../approval/paid-spend")>()),
  PAID_CALLS_PER_MINUTE: { paid_x: 1000 },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));

import { executeTool } from "../tool-executor";
import { computeActionHash } from "../../approval/exact-action";
import { createPaidSpend, MAX_PAID_CALLS_PER_RUN, recordSpendAdjust } from "../../approval/paid-spend";

const TENANT = "tenant-a";
const handler = vi.fn();
const estimate = vi.fn();
const tool = {
  name: "paid_x",
  description: "paid tool",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: (i: unknown) => estimate(i) },
  handler: (i: unknown) => { order.push("handler"); return handler(i); },
};
const plain = { ...tool, name: "plain_x", meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true } };
const input = { q: "hello" };

function makeCtx(over: { limit?: number | null; seed?: number; loop?: number } = {}) {
  let loop = Math.round((over.loop ?? 0) * 1e6);
  const charged: number[] = [];
  const spend = createPaidSpend({
    limitMicros: over.limit === undefined ? 1_000_000 : over.limit === null ? null : Math.round(over.limit * 1e6),
    seedMicros: Math.round((over.seed ?? 0) * 1e6),
    loopLlmMicros: () => loop,
    onCharge: (m) => { charged.push(m); },
  });
  return {
    charged,
    setLoop: (m: number) => { loop = m; },
    ctx: {
      runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: TENANT,
      autonomy: "AUTONOMOUS" as const,
      extraTools: new Map([[tool.name, tool as never], [plain.name, plain as never]]),
      spend,
      sequential: true as const, // PR-4a (A5): the paid branch needs the sequential executor's mark
    },
  };
}

function grant(est: number | null,name = "paid_x", inp: unknown = input) {
  const hash = computeActionHash({ tenantId: TENANT, runId: "run-1", type: "SPEND", toolName: name, input: inp, amountUsd: est });
  return { id: "ap-1", runId: "run-1", tenantId: TENANT, status: "APPROVED", nonce: "n", actionHash: hash, expiresAt: new Date(Date.now() + 60_000), consumedAt: null, decidedAt: new Date(Date.now() - 60_000) };
}
const reserveRow = (id: string, micros: number) => ({ id, action: "tool.spend", details: { estimatedMicros: micros } });

beforeEach(() => {
  vi.clearAllMocks();
  order.length = 0;
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  vi.stubEnv("JWT_SECRET", "test-only-adjustment-proof-key-0000000000");
  estimate.mockReturnValue(0.25);
  handler.mockResolvedValue({ ok: true });
  approvalCreate.mockImplementation(async () => { order.push("card"); return { id: "card-1" }; });
  approvalFindMany.mockResolvedValue([grant(0.25)]);
  approvalUpdateMany.mockImplementation(async () => { order.push("consume"); return { count: 1 }; });
  activityLogCreate.mockImplementation(async (a: { data: { action: string } }) => { order.push(a.data.action); return { id: `row-${activityLogCreate.mock.calls.length}` }; });
  activityLogFindMany.mockResolvedValue([]);
  runFindFirst.mockResolvedValue({ status: "RUNNING" });
  toolCallCreate.mockResolvedValue({ id: "tc-1" });
  toolCallCount.mockResolvedValue(0);
  transaction.mockImplementation(async (fn: (tx: unknown) => unknown, tx: unknown) => fn(tx));
  txQuery.mockResolvedValue([{ status: "RUNNING", now: new Date(), recent: 0 }]); // PR-4a: also the database clock and the per-minute count
  approvalFindFirst.mockResolvedValue(null);
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("P1 flag off: nothing new reads, writes or logs", () => {
  it("the paid test tool behaves like any money tool (card), and none of the new code runs", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "");
    const { ctx } = makeCtx();
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("PENDING_APPROVAL");
    expect(estimate).not.toHaveBeenCalled();
    expect(transaction).toHaveBeenCalledTimes(1); // the card and the run that waits for it, nothing else
    expect(activityLogFindMany).not.toHaveBeenCalled();
    expect(txExec).not.toHaveBeenCalled();
    expect(approvalFindMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
    expect(activityLogCreate.mock.calls.map((c) => c[0].data.action)).toEqual(["approval.requested"]);
    expect(approvalCreate.mock.calls[0][0].data).not.toHaveProperty("actionHash");
  });
  it("flag off, no approval needed (AUTONOMOUS, non-money tool with an estimate): runs as before, no spend row", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "false");
    const free = { ...tool, name: "free_x", meta: { requiresApproval: false, riskLevel: "low" as const, moneyTouching: false, estimateCostUsd: () => 5 } };
    const { ctx } = makeCtx();
    const r = await executeTool("free_x", input, { ...ctx, extraTools: new Map([["free_x", free as never]]) });
    expect(r.status).toBe("COMPLETED");
    expect(activityLogCreate).not.toHaveBeenCalled();
    // only the question every tool asks: was the run stopped (run/stopped-run.ts)
    for (const [query] of runFindFirst.mock.calls) expect(query).toEqual({ where: { id: "run-1", pipeline: { company: { tenantId: TENANT } } }, select: { status: true, completedAt: true } });
    expect(transaction).not.toHaveBeenCalled();
  });
  it("flag on but a tool WITHOUT estimateCostUsd: none of the paid machinery runs", async () => {
    approvalFindMany.mockResolvedValue([grant(null, "plain_x")]);
    const { ctx } = makeCtx();
    const r = await executeTool("plain_x", input, ctx);
    expect(r.status).toBe("COMPLETED");
    expect(transaction).not.toHaveBeenCalled();
    expect(activityLogFindMany).not.toHaveBeenCalled();
    expect(activityLogCreate.mock.calls.map((c) => c[0].data.action)).toEqual(["approval.consumed"]);
  });
});

describe("P2 (i) run state is read at run time, exactly RUNNING, before the grant is spent", () => {
  for (const status of ["PAUSED", "CANCELLED", "WAITING_APPROVAL", "COMPLETED", null]) {
    it(`${String(status)} → refused, grant NOT spent, no card, no handler`, async () => {
      runFindFirst.mockResolvedValue(status === null ? null : { status });
      const { ctx } = makeCtx();
      const r = await executeTool("paid_x", input, ctx);
      expect(r.status).toBe("FAILED");
      expect(approvalFindMany).not.toHaveBeenCalled();
      expect(approvalUpdateMany).not.toHaveBeenCalled();
      expect(approvalCreate).not.toHaveBeenCalled();
      expect(handler).not.toHaveBeenCalled();
      expect(activityLogCreate).not.toHaveBeenCalled();
    });
  }
  it("a status read that throws is a refusal too (unreadable = RET)", async () => {
    runFindFirst.mockRejectedValue(new Error("db down"));
    const { ctx } = makeCtx();
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("the status read is tenant-scoped (through the run's pipeline company)", async () => {
    const { ctx } = makeCtx();
    await executeTool("paid_x", input, ctx);
    expect(runFindFirst.mock.calls[0][0].where).toEqual({ id: "run-1", pipeline: { company: { tenantId: TENANT } } });
  });
});

describe("P2 (ii) estimate ≤ remaining budget, before the grant and before the card", () => {
  it("estimate above the remainder → refused; no card is shown to the human, grant unspent", async () => {
    approvalFindMany.mockResolvedValue([]); // no grant: would open a card
    const { ctx } = makeCtx({ limit: 0.2 });
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("FAILED");
    expect(approvalCreate).not.toHaveBeenCalled();
    expect(approvalFindMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("estimate equals the remainder → passes (card opens when there is no grant yet)", async () => {
    approvalFindMany.mockResolvedValue([]);
    const { ctx } = makeCtx({ limit: 0.25 });
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("PENDING_APPROVAL");
    expect(approvalCreate.mock.calls[0][0].data.amountUsd).toBe(0.25); // the card shows the estimate
  });
  it("one micro-dollar above the remainder → refused", async () => {
    estimate.mockReturnValue(0.250001);
    const { ctx } = makeCtx({ limit: 0.25 });
    expect((await executeTool("paid_x", input, ctx)).status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
  });
  it("remaining counts loop cost, earlier steps' seed and the run's recorded paid spend", async () => {
    activityLogFindMany.mockResolvedValue([reserveRow("s1", 300_000)]);
    const { ctx } = makeCtx({ limit: 1, seed: 0.3, loop: 0.2 }); // 0.3 + 0.2 + 0.3 recorded → 0.2 left < 0.25
    expect((await executeTool("paid_x", input, ctx)).status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
  });
  it("undefined budget → refused (never unlimited)", async () => {
    const { ctx } = makeCtx({ limit: null });
    expect((await executeTool("paid_x", input, ctx)).status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
  });
  it("estimate NaN / Infinity / negative / array / a throwing estimator → refused (design §10 item 18)", async () => {
    for (const bad of [NaN, Infinity, -1, [1], "1", undefined]) {
      estimate.mockReturnValue(bad);
      const { ctx } = makeCtx();
      expect((await executeTool("paid_x", input, ctx)).status, String(bad)).toBe("FAILED");
    }
    estimate.mockImplementation(() => { throw new Error("boom"); });
    const { ctx } = makeCtx();
    expect((await executeTool("paid_x", input, ctx)).status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(approvalCreate).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("no spend object on the context (e.g. the approved-call replay, wired in PR-4) → refused before the grant", async () => {
    const { ctx } = makeCtx();
    const { spend: _spend, ...noSpend } = ctx;
    const r = await executeTool("paid_x", input, noSpend);
    expect(r.status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("a hierarchical loop keeps the refusal for paid tools", async () => {
    const { ctx } = makeCtx();
    const r = await executeTool("paid_x", input, { ...ctx, hierarchical: "worker" });
    expect(r.status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});

describe(`P2 (iii) per-run cap of ${MAX_PAID_CALLS_PER_RUN} paid calls`, () => {
  const rows = (n: number) => Array.from({ length: n }, (_, i) => reserveRow(`s${i}`, 1));
  it("9 recorded → the 10th call runs", async () => {
    activityLogFindMany.mockResolvedValue(rows(9));
    const { ctx } = makeCtx();
    expect((await executeTool("paid_x", input, ctx)).status).toBe("COMPLETED");
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("10 recorded → the 11th is refused before the grant is spent", async () => {
    activityLogFindMany.mockResolvedValue(rows(10));
    const { ctx } = makeCtx();
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("the cap is re-checked under the run lock (a call that slipped in between the read and the reserve)", async () => {
    // outside the lock: 9 → passes the pre-check; inside the lock: 10 → refused, handler never runs
    activityLogFindMany.mockResolvedValueOnce(rows(9)).mockResolvedValueOnce(rows(10));
    const { ctx } = makeCtx();
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("FAILED");
    expect(handler).not.toHaveBeenCalled();
    expect(activityLogCreate.mock.calls.map((c) => c[0].data.action)).not.toContain("tool.spend");
  });
});

describe("P4 spend record: before the handler, append-only, no input content", () => {
  it("order: grant spent → spend row → handler → result row", async () => {
    const { ctx } = makeCtx();
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("COMPLETED");
    expect(order).toEqual(["consume", "approval.consumed", "tool.spend", "handler", "tool.spend.result"]);
  });
  it("the spend row carries run, step, tool, approval, estimate, payer — and nothing of the input", async () => {
    const secret = { q: "secret-prompt-text" };
    approvalFindMany.mockResolvedValue([grant(0.25, "paid_x", secret)]);
    const { ctx } = makeCtx();
    await executeTool("paid_x", secret, ctx);
    const spendRow = activityLogCreate.mock.calls.map((c) => c[0].data).find((d) => d.action === "tool.spend")!;
    expect(spendRow).toMatchObject({
      tenantId: TENANT, actor: "system", action: "tool.spend", resource: "run", resourceId: "run-1",
      details: { runId: "run-1", runStepId: "step-1", toolName: "paid_x", approvalId: "ap-1", estimatedUsd: 0.25, estimatedMicros: 250_000, paidBy: "platform" },
    });
    expect(JSON.stringify(spendRow)).not.toContain("secret-prompt-text");
  });
  it("a spend row that cannot be written → the handler is NOT called (no unrecorded spend), ledger not charged", async () => {
    activityLogCreate.mockImplementation(async (a: { data: { action: string } }) => {
      if (a.data.action === "tool.spend") throw new Error("disk full");
      return { id: "x" };
    });
    const { ctx } = makeCtx();
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("FAILED");
    expect(handler).not.toHaveBeenCalled();
    expect(ctx.spend.remainingUsd()).toBe(1); // nothing ran, nothing stays charged in memory
  });
  it("charge goes into the loop ledger BEFORE the handler runs, so a throwing handler cannot lose it", async () => {
    handler.mockRejectedValue(new Error("provider exploded"));
    const { ctx, charged } = makeCtx();
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("FAILED");
    expect(charged).toEqual([250_000]);
    expect(ctx.spend.remainingUsd()).toBe(0.75);
    const results = activityLogCreate.mock.calls.map((c) => c[0].data).filter((d) => d.action === "tool.spend.result");
    expect(results).toHaveLength(1);
    expect(results[0].details).toMatchObject({ outcome: "failed", spendId: expect.any(String) });
  });
  it("a timeout-shaped failure is 'unknown' (the provider may have charged)", async () => {
    handler.mockRejectedValue(Object.assign(new Error("timed out"), { name: "TimeoutError" }));
    const { ctx } = makeCtx();
    await executeTool("paid_x", input, ctx);
    const res = activityLogCreate.mock.calls.map((c) => c[0].data).find((d) => d.action === "tool.spend.result")!;
    expect(res.details.outcome).toBe("unknown");
  });
  it("a real cost returned by the handler writes ONE correction row at min(actual, estimate)", async () => {
    handler.mockResolvedValue({ ok: true, costUsd: 0.1 });
    const { ctx } = makeCtx();
    await executeTool("paid_x", input, ctx);
    const adj = activityLogCreate.mock.calls.map((c) => c[0].data).filter((d) => d.action === "tool.spend.adjust");
    expect(adj).toHaveLength(1);
    expect(adj[0].details).toMatchObject({ actualMicros: 100_000 });
  });
  it("an actual above the estimate never raises the record; no actual → the estimate stays (no row)", async () => {
    handler.mockResolvedValue({ ok: true, costUsd: 9 });
    const { ctx } = makeCtx();
    await executeTool("paid_x", input, ctx);
    const adj = activityLogCreate.mock.calls.map((c) => c[0].data).filter((d) => d.action === "tool.spend.adjust");
    expect(adj.every((a) => a.details.actualMicros <= 250_000)).toBe(true);
    activityLogCreate.mockClear();
    handler.mockResolvedValue({ ok: true });
    const { ctx: c2 } = makeCtx();
    await executeTool("paid_x", input, c2);
    expect(activityLogCreate.mock.calls.map((c) => c[0].data.action)).not.toContain("tool.spend.adjust");
  });
  it("nothing is ever updated or deleted (append-only)", async () => {
    const { ctx } = makeCtx();
    await executeTool("paid_x", input, ctx);
    expect(Object.keys((await import("../../../lib/db")).prisma.activityLog).sort()).toEqual(["create", "findMany"]);
  });
});

describe("review fixes", () => {
  const correction = async () => {
    const create = vi.fn().mockResolvedValue({ id: "a1" });
    expect(await recordSpendAdjust({ activityLog: { create, findMany: vi.fn() } }, {
      tenantId: TENANT, runId: "run-1", spendId: "s1", estimateMicros: 1_000_000, actualUsd: 0.1,
    })).toBe(true);
    return { id: "a1", ...create.mock.calls[0][0].data };
  };

  it.each(["unsigned", "edited", "different reservation", "different estimate", "rotated key"])(
    "BRA-356: %s correction cannot release budget or consume an approval",
    async (change) => {
      const adj = await correction();
      const id = change === "different reservation" ? "s2" : "s1";
      if (change === "unsigned") adj.details = { spendId: id, actualMicros: 100_000, runId: "run-1" };
      if (change === "edited") adj.details.actualMicros = 0;
      if (change === "different reservation") adj.details.spendId = id;
      if (change === "rotated key") vi.stubEnv("JWT_SECRET", "test-only-adjustment-proof-key-1111111111");
      activityLogFindMany.mockResolvedValue([reserveRow(id, change === "different estimate" ? 900_000 : 1_000_000), adj]);
      estimate.mockReturnValue(1.5);
      approvalFindMany.mockResolvedValue([grant(1.5)]);
      const r = await executeTool("paid_x", input, makeCtx({ limit: 2 }).ctx);
      expect(r.status).toBe("FAILED");
      expect(handler).not.toHaveBeenCalled();
      expect(approvalUpdateMany).not.toHaveBeenCalled();
    },
  );

  it("a correction row lowered an earlier call: the next call the run lock authorised still RUNS (no spent grant without a run)", async () => {
    // limit 2.00; own charge of call 1 stays 1.00 in memory while its recorded total fell to 0.10 (reserve 1.00, adjust 0.10)
    const { ctx } = makeCtx({ limit: 2 });
    expect(ctx.spend.charge(1).ok).toBe(true);
    activityLogFindMany.mockResolvedValue([reserveRow("s1", 1_000_000), await correction()]);
    estimate.mockReturnValue(1.5);
    approvalFindMany.mockResolvedValue([grant(1.5)]);
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("COMPLETED");
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("BRA-356: the lock checks the correction again before spending the grant", async () => {
    const adj = await correction();
    const reserve = reserveRow("s1", 1_000_000);
    activityLogFindMany.mockResolvedValueOnce([reserve, adj])
      .mockResolvedValue([reserve, { ...adj, details: { ...adj.details, actualMicros: 0 } }]);
    estimate.mockReturnValue(1.5);
    approvalFindMany.mockResolvedValue([grant(1.5)]);
    await executeTool("paid_x", input, makeCtx({ limit: 2 }).ctx);
    expect(activityLogFindMany.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it.each(["missing", "read failure"])("BRA-356: no correction when run status is unknown (%s)", async (reason) => {
    handler.mockResolvedValue({ ok: true, costUsd: 0.01 });
    runFindFirst.mockImplementation(async () => {
      if (handler.mock.calls.length === 0) return { status: "RUNNING" };
      if (reason === "missing") return null;
      throw new Error("read failed");
    });
    await executeTool("paid_x", input, makeCtx().ctx);
    expect(handler).toHaveBeenCalledOnce();
    expect(activityLogCreate.mock.calls.map((c) => c[0].data.action)).not.toContain("tool.spend.adjust");
  });
  it("a call cancelled in flight writes NO correction row (no refund after a cancel)", async () => {
    handler.mockResolvedValue({ ok: true, costUsd: 0.01 });
    runFindFirst.mockImplementation(async () => ({ status: handler.mock.calls.length ? "CANCELLED" : "RUNNING" }));
    const { ctx } = makeCtx();
    await executeTool("paid_x", input, ctx);
    expect(handler).toHaveBeenCalledOnce();
    expect(activityLogCreate.mock.calls.map((c) => c[0].data.action)).not.toContain("tool.spend.adjust");
  });
  it("a positive sub-micro estimate counts as one micro-dollar, never free", async () => {
    estimate.mockReturnValue(4e-7);
    approvalFindMany.mockResolvedValue([grant(0.000001)]);
    const { ctx } = makeCtx({ limit: 0 });
    expect((await executeTool("paid_x", input, ctx)).status).toBe("FAILED");
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("r2 N2: the run status is re-read under the run lock, before the spend row", () => {
  for (const status of ["CANCELLED", "PAUSED", "WAITING_APPROVAL", null]) {
    it(`gate read RUNNING, then ${String(status)} at reserve time → refused, no tool.spend row, handler not called`, async () => {
      txQuery.mockResolvedValue(status === null ? [] : [{ status }]);
      const { ctx } = makeCtx();
      const r = await executeTool("paid_x", input, ctx);
      expect(r.status).toBe("FAILED");
      expect(handler).not.toHaveBeenCalled();
      expect(activityLogCreate.mock.calls.map((c) => c[0].data.action)).not.toContain("tool.spend");
      expect(ctx.spend.remainingUsd()).toBe(1);
    });
  }
  it("a failing status re-read refuses too", async () => {
    txQuery.mockRejectedValue(new Error("db"));
    const { ctx } = makeCtx();
    expect((await executeTool("paid_x", input, ctx)).status).toBe("FAILED");
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("r2 N5: the reserve transaction runs at READ COMMITTED, said in code", () => {
  it("tenantTx gets isolationLevel ReadCommitted", async () => {
    const { ctx } = makeCtx();
    await executeTool("paid_x", input, ctx);
    expect(txOptions).toHaveBeenCalledWith(expect.objectContaining({ isolationLevel: "ReadCommitted" }));
  });
});

describe("r3 M6/M3: the status query under the lock is tenant-scoped and row-locked; a missing budget share is permanent", () => {
  it("M6 the FOR SHARE status query carries the call's tenant AND the run id", async () => {
    await executeTool("paid_x", input, makeCtx().ctx);
    const [strings, ...values] = txQuery.mock.calls[0] as [string[], ...unknown[]];
    const sql = strings.join("?");
    expect(sql).toContain("FOR SHARE");
    expect(sql).toMatch(/c\.tenant_id = \?/);
    expect(values).toEqual(["run-1", TENANT]);
  });
  it("M3 no budget share → paidRefusedPermanent (the replay will not retry it on every resume); other gate refusals stay transient", async () => {
    const { spend: _s, ...noSpend } = makeCtx().ctx;
    const a = await executeTool("paid_x", input, noSpend);
    expect(a.paidRefused).toBe(true);
    expect(a.paidRefusedPermanent).toBe(true);
    runFindFirst.mockResolvedValue({ status: "PAUSED" });
    const b = await executeTool("paid_x", input, makeCtx().ctx);
    expect(b.paidRefused).toBe(true);
    expect(b.paidRefusedPermanent).toBeUndefined();
  });
});

describe("r2 N3: a refused paid call says it was NOT run (flag for the replay path)", () => {
  it("every refusal before the grant is spent carries paidRefused", async () => {
    runFindFirst.mockResolvedValue({ status: "PAUSED" });
    const a = await executeTool("paid_x", input, makeCtx().ctx);
    expect(a.paidRefused).toBe(true);
    runFindFirst.mockResolvedValue({ status: "RUNNING" });
    const b = await executeTool("paid_x", input, makeCtx({ limit: 0.01 }).ctx);
    expect(b.paidRefused).toBe(true);
    const { spend: _s, ...noSpend } = makeCtx().ctx;
    expect((await executeTool("paid_x", input, noSpend)).paidRefused).toBe(true);
    estimate.mockReturnValue(NaN);
    expect((await executeTool("paid_x", input, makeCtx().ctx)).paidRefused).toBe(true);
  });
  it("a handler failure is NOT paidRefused (it ran)", async () => {
    handler.mockRejectedValue(new Error("x"));
    const r = await executeTool("paid_x", input, makeCtx().ctx);
    expect(r.status).toBe("FAILED");
    expect(r.paidRefused).toBeUndefined();
  });
});

describe("r2 N6: test gaps", () => {
  it("a spend record that cannot be read at the gate refuses: grant unspent, no handler", async () => {
    activityLogFindMany.mockRejectedValue(new Error("read failed"));
    const r = await executeTool("paid_x", input, makeCtx().ctx);
    expect(r.status).toBe("FAILED");
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("every spend-record read carries the call's own tenant (gate read AND the read under the lock)", async () => {
    await executeTool("paid_x", input, makeCtx().ctx);
    expect(activityLogFindMany.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const c of activityLogFindMany.mock.calls) {
      expect(c[0].where).toMatchObject({ tenantId: TENANT, resource: "run", resourceId: "run-1" });
    }
    for (const c of activityLogCreate.mock.calls.filter((x) => String(x[0].data.action).startsWith("tool.spend"))) {
      expect(c[0].data.tenantId).toBe(TENANT);
    }
  });
});

describe("P5 cancel: no refund, in-flight outcome recorded, nothing starts afterwards", () => {
  it("run cancelled while the handler ran → result cancelled_in_flight, charge stays", async () => {
    // RUNNING at every read before the handler, CANCELLED at the one after it
    runFindFirst.mockImplementation(async () => ({ status: handler.mock.calls.length ? "CANCELLED" : "RUNNING" }));
    const { ctx, charged } = makeCtx();
    await executeTool("paid_x", input, ctx);
    const res = activityLogCreate.mock.calls.map((c) => c[0].data).find((d) => d.action === "tool.spend.result")!;
    expect(res.details.outcome).toBe("cancelled_in_flight");
    expect(charged).toEqual([250_000]);
    expect(ctx.spend.remainingUsd()).toBe(0.75);
  });
  it("after the cancel the next paid call does not start", async () => {
    runFindFirst.mockResolvedValue({ status: "CANCELLED" });
    const { ctx } = makeCtx();
    const r = await executeTool("paid_x", input, ctx);
    expect(r.status).toBe("FAILED");
    expect(handler).not.toHaveBeenCalled();
  });
});
