/**
 * BRA-227 PR-4a — the paid-call execution core, through the REAL executeTool with a request-scoped fake paid tool
 * (extraTools). The four real paid tools stay refused in this PR (tool-executor-paid-refusal.test.ts).
 *
 *   A1 one transaction: run lock → tenant+tool lock → run RUNNING → record → grant CAS → spend row → commit; handler after commit;
 *      a refusal inside it writes nothing, keeps the grant, and says "not run" (temporary)
 *   A2 per-minute counter (tenant + tool, 60 s, database clock, spend rows written before the handler)
 *   A3 the use window is judged on the DATABASE clock inside the same transaction
 *   A4 a replay spends its OWN approval (by id)
 *   A5 the paid branch needs spend + `sequential` + not hierarchical
 *   A6 one PENDING card per (tenant, run, action digest); the digest covers the whole input
 *   A7 a record read that hits the read cap is "unreadable" → refuse
 *   A8 handler outcome mapping: FAILED → failed, UNKNOWN → unknown, estimate always stays
 * The per-minute limits are injected through a partial mock of the PAID_CALLS_PER_MINUTE constant (the real one is empty).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Who may still decide is not the matter here: decider-right.test.ts and db/approver-right-lost.db.test.ts.
vi.mock("../../approval/decider-right", async (original) => ({ ...await original<typeof import("../../approval/decider-right")>(), deciderStands: async () => true }));

const events: string[] = [];
const approvalCreate = vi.hoisted(() => vi.fn());
const approvalFindMany = vi.hoisted(() => vi.fn());
const approvalFindFirst = vi.hoisted(() => vi.fn());
const approvalUpdateMany = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const activityLogFindMany = vi.hoisted(() => vi.fn());
const runFindFirst = vi.hoisted(() => vi.fn());
const toolCallCreate = vi.hoisted(() => vi.fn());
const toolCallCount = vi.hoisted(() => vi.fn());
const txExec = vi.hoisted(() => vi.fn());
const txQuery = vi.hoisted(() => vi.fn());
const transaction = vi.hoisted(() => vi.fn());
const stepFindFirst = vi.hoisted(() => vi.fn());
const stepFindMany = vi.hoisted(() => vi.fn());
const LIMITS = vi.hoisted(() => ({ paid_x: 3 }) as Record<string, number>);

vi.mock("../../../lib/db", () => {
  const activityLog = { create: (...a: unknown[]) => activityLogCreate(...a), findMany: (...a: unknown[]) => activityLogFindMany(...a) };
  const approval = {
    create: (...a: unknown[]) => approvalCreate(...a),
    findMany: (...a: unknown[]) => approvalFindMany(...a),
    findFirst: (...a: unknown[]) => approvalFindFirst(...a),
    updateMany: (...a: unknown[]) => approvalUpdateMany(...a),
    deleteMany: vi.fn(),
  };
  return {
    prisma: {
      approval,
      runStep: { findFirst: (...a: unknown[]) => stepFindFirst(...a), findMany: (...a: unknown[]) => stepFindMany(...a) },
      run: { findFirst: (...a: unknown[]) => runFindFirst(...a), updateMany: async () => ({ count: 1 }) },
      activityLog,
      toolCall: { create: (...a: unknown[]) => toolCallCreate(...a), count: (...a: unknown[]) => toolCallCount(...a) },
      company: { findFirst: vi.fn() },
      $executeRaw: (...a: unknown[]) => txExec(...a),
      $queryRaw: (...a: unknown[]) => txQuery(...a),
    },
    tenantTx: (fn: (tx: unknown) => unknown) => transaction(fn, { $executeRaw: txExec, $queryRaw: txQuery, activityLog, approval,
      run: { findFirst: (...a: unknown[]) => runFindFirst(...a), updateMany: async () => ({ count: 1 }) } }),
  };
});
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../approval/paid-spend", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../approval/paid-spend")>();
  return { ...actual, PAID_CALLS_PER_MINUTE: LIMITS };
});

import { executeTool } from "../tool-executor";
import { computeActionHash } from "../../approval/exact-action";
import { createPaidSpend } from "../../approval/paid-spend";

const TENANT = "tenant-a";
const MIN = 60_000;
const handler = vi.fn();
const mkTool = (name: string) => ({
  name,
  description: "paid tool",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => 0.25 },
  handler: (i: unknown) => { events.push("handler"); return handler(i); },
});
const tool = mkTool("paid_x");
const unmapped = mkTool("paid_unmapped");
const plain = { ...mkTool("plain_x"), meta: { requiresApproval: true, riskLevel: "medium" as const, moneyTouching: false } };
const input = { q: "hello" };

let dbNow = new Date();
let txStatus = "RUNNING";
let txRecent: unknown = 0;

function makeCtx(over: Record<string, unknown> = {}) {
  const spend = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
  return {
    runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: TENANT, autonomy: "AUTONOMOUS" as const,
    extraTools: new Map([[tool.name, tool as never], [unmapped.name, unmapped as never], [plain.name, plain as never]]),
    spend, sequential: true,
    ...over,
  } as never;
}
function grant(over: Record<string, unknown> = {}, name = "paid_x", inp: unknown = input, est: number | null = 0.25) {
  const hash = computeActionHash({ tenantId: TENANT, runId: "run-1", type: "SPEND", toolName: name, input: inp, amountUsd: est });
  return {
    id: "ap-1", runId: "run-1", tenantId: TENANT, status: "APPROVED", nonce: "n", actionHash: hash,
    expiresAt: new Date(dbNow.getTime() + 60 * MIN), consumedAt: null, decidedAt: new Date(dbNow.getTime() - 5 * MIN),
    ...over,
  };
}
const spendRows = () => activityLogCreate.mock.calls.map((c) => c[0].data).filter((d: { action: string }) => d.action === "tool.spend");
const resultRows = () => activityLogCreate.mock.calls.map((c) => c[0].data).filter((d: { action: string }) => d.action === "tool.spend.result");

beforeEach(() => {
  vi.clearAllMocks();
  events.length = 0;
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  for (const k of Object.keys(LIMITS)) delete LIMITS[k];
  LIMITS.paid_x = 3;
  dbNow = new Date();
  txStatus = "RUNNING";
  txRecent = 0;
  handler.mockResolvedValue({ ok: true });
  approvalCreate.mockImplementation(async () => { events.push("card"); return { id: "card-1" }; });
  approvalFindMany.mockImplementation(async () => [grant()]);
  approvalFindFirst.mockResolvedValue(null);
  approvalUpdateMany.mockImplementation(async () => { events.push("consume"); return { count: 1 }; });
  activityLogCreate.mockImplementation(async (a: { data: { action: string } }) => { events.push(a.data.action); return { id: `row-${activityLogCreate.mock.calls.length}` }; });
  activityLogFindMany.mockResolvedValue([]);
  runFindFirst.mockResolvedValue({ status: "RUNNING" });
  stepFindFirst.mockResolvedValue({ stepIndex: 0 });
  stepFindMany.mockResolvedValue([{ id: "step-0" }, { id: "step-1" }]); // an earlier attempt of the same step, and its own row
  toolCallCreate.mockResolvedValue({ id: "tc-1" });
  toolCallCount.mockResolvedValue(0);
  txExec.mockResolvedValue(0);
  txQuery.mockImplementation(async () => [{ status: txStatus, now: dbNow, recent: txRecent }]);
  transaction.mockImplementation(async (fn: (tx: unknown) => unknown, tx: unknown) => {
    events.push("tx:begin");
    try {
      const r = await fn(tx);
      events.push("tx:commit");
      return r;
    } catch (e) {
      events.push("tx:rollback");
      throw e;
    }
  });
});
afterEach(() => { vi.unstubAllEnvs(); });

describe("A1 · reserve + grant spend in ONE transaction", () => {
  it("the grant is spent INSIDE the transaction (after the checks, before the spend row) and the handler runs only AFTER the commit", async () => {
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.status).toBe("COMPLETED");
    const i = (e: string) => events.indexOf(e);
    expect(i("tx:begin")).toBeGreaterThanOrEqual(0);
    expect(i("consume")).toBeGreaterThan(i("tx:begin"));
    expect(i("tool.spend")).toBeGreaterThan(i("consume"));
    expect(i("tx:commit")).toBeGreaterThan(i("tool.spend"));
    expect(i("handler")).toBeGreaterThan(i("tx:commit"));
    expect(events.filter((e) => e === "consume")).toHaveLength(1);
  });
  it("lock order is FIXED: the run lock first, then the tenant+tool lock", async () => {
    await executeTool("paid_x", input, makeCtx());
    const locks = txExec.mock.calls.filter((c) => String((c[0] as string[]).join("?")).includes("pg_advisory_xact_lock"));
    expect(locks.length).toBe(2);
    expect(locks[0].slice(1).join("|")).toContain("run-1");
    expect(locks[1].slice(1).join("|")).toContain(TENANT);
    expect(locks[1].slice(1).join("|")).toContain("paid_x");
  });
  it("a refusal INSIDE the transaction (budget re-check) writes nothing, spends no grant, and is marked temporary ('not run')", async () => {
    // the pre-gate read sees an empty record; the read under the lock sees 0.90 already spent by a sibling loop
    activityLogFindMany.mockResolvedValueOnce([]).mockResolvedValue([{ id: "s0", action: "tool.spend", details: { estimatedMicros: 900_000 } }]);
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.paidRefused).toBe(true);
    expect(r.paidRefusedPermanent).toBeUndefined();
    expect(r.error).not.toMatch(/ran|failed after/i);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(spendRows()).toHaveLength(0);
    expect(handler).not.toHaveBeenCalled();
  });
  it("a run that was cancelled between the gate and the lock (status re-read under FOR SHARE) → temporary refusal, grant intact", async () => {
    txStatus = "CANCELLED";
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.paidRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(spendRows()).toHaveLength(0);
    expect(handler).not.toHaveBeenCalled();
  });
  it("a transaction that cannot commit (database error) → temporary refusal, handler not called", async () => {
    transaction.mockRejectedValueOnce(new Error("connection lost"));
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.paidRefused).toBe(true);
    expect(handler).not.toHaveBeenCalled();
  });
  it("the grant was taken by someone else inside the transaction (CAS lost) → nothing runs, no spend row", async () => {
    approvalUpdateMany.mockResolvedValue({ count: 0 });
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-1" }));
    expect(r.replayRefused).toBe(true);
    expect(spendRows()).toHaveLength(0);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("A2 · per-minute counter (tenant + tool, 60 s, database clock)", () => {
  it("limit 3: the 3rd call passes (2 already in the last minute), the 4th is refused (3 already)", async () => {
    txRecent = 2;
    expect((await executeTool("paid_x", input, makeCtx())).status).toBe("COMPLETED");
    approvalUpdateMany.mockClear();
    handler.mockClear();
    txRecent = 3;
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.paidRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("when the window empties the call passes again (same grant, never spent by the refusal)", async () => {
    txRecent = 3;
    expect((await executeTool("paid_x", input, makeCtx())).paidRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    txRecent = 0;
    expect((await executeTool("paid_x", input, makeCtx())).status).toBe("COMPLETED");
    expect(approvalUpdateMany).toHaveBeenCalledTimes(1);
  });
  it("a paid tool with NO entry in the limit map: the limit is unknown → refused (not unlimited)", async () => {
    approvalFindMany.mockImplementation(async () => [grant({}, "paid_unmapped")]);
    const r = await executeTool("paid_unmapped", input, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.paidRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("an unusable limit (0, negative, NaN, non-integer) is unknown too → refused", async () => {
    for (const bad of [0, -1, Number.NaN, 2.5, Number.POSITIVE_INFINITY]) {
      LIMITS.paid_x = bad;
      txRecent = 0;
      const r = await executeTool("paid_x", input, makeCtx());
      expect(r.paidRefused, String(bad)).toBe(true);
    }
    expect(handler).not.toHaveBeenCalled();
  });
  it("the count query is tenant-scoped, tool-scoped, counts the spend rows, uses a 60 s window on the database clock", async () => {
    await executeTool("paid_x", input, makeCtx());
    const q = txQuery.mock.calls.find((c) => String((c[0] as string[]).join("?")).includes("tool.spend"));
    expect(q).toBeDefined();
    const sql = (q![0] as string[]).join("?");
    expect(sql).toMatch(/tenant_id/);
    expect(sql).toMatch(/60 seconds/);
    expect(sql).toMatch(/clock_timestamp\(\)/);
    const values = q!.slice(1);
    expect(values).toContain(TENANT);
    expect(values).toContain("paid_x");
  });
  it("an unreadable count (null / text) → refused", async () => {
    for (const bad of [null, undefined, "x", -1, 1.5]) {
      txRecent = bad;
      expect((await executeTool("paid_x", input, makeCtx())).paidRefused, String(bad)).toBe(true);
    }
    expect(handler).not.toHaveBeenCalled();
  });
  it("the REAL limit map holds exactly the four real tools (wired in PR-4b; it was empty in PR-4a)", async () => {
    const real = await vi.importActual<typeof import("../../approval/paid-spend")>("../../approval/paid-spend");
    expect(Object.keys(real.PAID_CALLS_PER_MINUTE).sort()).toEqual(["generate_image", "generate_video", "text_to_speech", "web_research_deep"]);
  });
});

describe("A3 · the use window is judged on the database clock, in the same transaction", () => {
  it("a replay whose decision is 30:00 old on the DB clock is refused, 29:59 runs", async () => {
    approvalFindMany.mockImplementation(async () => [grant({ decidedAt: new Date(dbNow.getTime() - 30 * MIN) })]);
    const ctx = makeCtx({ replayApproved: true, replayApprovalId: "ap-1" });
    const r = await executeTool("paid_x", input, ctx);
    expect(r.replayRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    approvalFindMany.mockImplementation(async () => [grant({ decidedAt: new Date(dbNow.getTime() - (30 * MIN - 1000)) })]);
    expect((await executeTool("paid_x", input, ctx)).status).toBe("COMPLETED");
  });
  it("decision time empty, or more than 5 minutes ahead of the DB clock → refused", async () => {
    const ctx = makeCtx({ replayApproved: true, replayApprovalId: "ap-1" });
    for (const decidedAt of [null, new Date("nope"), new Date(dbNow.getTime() + 6 * MIN)]) {
      approvalFindMany.mockImplementation(async () => [grant({ decidedAt })]);
      expect((await executeTool("paid_x", input, ctx)).replayRefused, String(decidedAt)).toBe(true);
    }
    expect(handler).not.toHaveBeenCalled();
  });
  it("the application clock does not decide: DB clock 2 h behind the app clock, decision 10 min old on the DB clock → runs", async () => {
    dbNow = new Date(Date.now() - 120 * MIN);
    approvalFindMany.mockImplementation(async () => [grant()]); // decided dbNow-5min, expires dbNow+60min = app now - 55 min
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-1" }));
    expect(r.status).toBe("COMPLETED");
  });
  it("the window holds for NON-paid exact-action grants too (flag on): a 31-minute-old grant of an approval-gated tool is not spent", async () => {
    approvalFindMany.mockImplementation(async () => [grant({ decidedAt: new Date(Date.now() - 31 * MIN), expiresAt: new Date(Date.now() + 60 * MIN) }, "plain_x", input, null)]);
    const r = await executeTool("plain_x", input, makeCtx({ spend: undefined, sequential: undefined, replayApproved: true, replayApprovalId: "ap-1" }));
    expect(r.replayRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("A4 · a replay spends the grant of ITS OWN approval", () => {
  it("two eligible grants for the same action: the replay of the newer approval spends the newer one, not the oldest", async () => {
    approvalFindMany.mockImplementation(async () => [
      grant({ id: "ap-old", decidedAt: new Date(dbNow.getTime() - 20 * MIN) }),
      grant({ id: "ap-new", decidedAt: new Date(dbNow.getTime() - 5 * MIN) }),
    ]);
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-new" }));
    expect(r.status).toBe("COMPLETED");
    expect(approvalUpdateMany).toHaveBeenCalledTimes(1);
    expect(approvalUpdateMany.mock.calls[0][0].where.id).toBe("ap-new");
    expect(spendRows()[0].details.approvalId).toBe("ap-new");
  });
  it("the approval id names a grant for a DIFFERENT input than the call → refused, nothing spent (no other grant is used instead)", async () => {
    approvalFindMany.mockImplementation(async () => [
      grant({ id: "ap-x" }, "paid_x", { q: "something else" }),
      grant({ id: "ap-ok" }),
    ]);
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-x" }));
    expect(r.replayRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("the model path (no approval id) is unchanged: the oldest eligible grant is spent", async () => {
    approvalFindMany.mockImplementation(async () => [
      grant({ id: "ap-old", decidedAt: new Date(dbNow.getTime() - 20 * MIN) }),
      grant({ id: "ap-new", decidedAt: new Date(dbNow.getTime() - 5 * MIN) }),
    ]);
    await executeTool("paid_x", input, makeCtx());
    expect(approvalUpdateMany.mock.calls[0][0].where.id).toBe("ap-old");
  });
});

describe("A5 · the paid branch needs spend + sequential + not hierarchical", () => {
  it("spend present but NO `sequential` mark → permanent refusal before any read", async () => {
    const r = await executeTool("paid_x", input, makeCtx({ sequential: undefined }));
    expect(r.status).toBe("FAILED");
    expect(r.paidRefused).toBe(true);
    expect(r.paidRefusedPermanent).toBe(true);
    expect(activityLogFindMany).not.toHaveBeenCalled();
    expect(approvalFindMany).not.toHaveBeenCalled();
    expect(approvalCreate).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("`sequential` must be exactly true (false, 'true', 1 → refused)", async () => {
    for (const v of [false, "true", 1]) {
      const r = await executeTool("paid_x", input, makeCtx({ sequential: v }));
      expect(r.paidRefusedPermanent, String(v)).toBe(true);
    }
  });
  it("sequential but NO spend → refused (unchanged)", async () => {
    const r = await executeTool("paid_x", input, makeCtx({ spend: undefined }));
    expect(r.paidRefusedPermanent).toBe(true);
  });
  it("hierarchical (even with spend and sequential) → refused", async () => {
    const r = await executeTool("paid_x", input, makeCtx({ hierarchical: "worker" }));
    expect(r.status).toBe("FAILED");
    expect(r.error).toMatch(/hierarchical/);
    expect(handler).not.toHaveBeenCalled();
  });
  it("spend + sequential + not hierarchical → runs", async () => {
    expect((await executeTool("paid_x", input, makeCtx())).status).toBe("COMPLETED");
  });
});

describe("A6 · one PENDING card per (tenant, run, action digest) — paid branch only", () => {
  const hashOf = (inp: unknown) => computeActionHash({ tenantId: TENANT, runId: "run-1", type: "SPEND", toolName: "paid_x", input: inp, amountUsd: 0.25 });
  beforeEach(() => { approvalFindMany.mockResolvedValue([]); });

  it("a PENDING card for the same action exists → no new card, that one is returned (the run still pauses on it)", async () => {
    approvalFindFirst.mockImplementation(async (a: { where: { actionHash?: string; status?: string } }) => (a.where.status === "PENDING" && a.where.actionHash === hashOf({ q: "a" }) ? { id: "card-existing" } : null));
    const r = await executeTool("paid_x", { q: "a" }, makeCtx());
    expect(r.status).toBe("PENDING_APPROVAL");
    expect(r.approvalId).toBe("card-existing");
    expect(approvalCreate).not.toHaveBeenCalled();
  });
  it("the lookup is tenant + run + action-digest scoped", async () => {
    await executeTool("paid_x", { q: "a" }, makeCtx());
    const w = approvalFindFirst.mock.calls.map((c) => c[0].where).find((x: { status?: string }) => x.status === "PENDING");
    expect(w).toMatchObject({ tenantId: TENANT, runId: "run-1", status: "PENDING", actionHash: hashOf({ q: "a" }) });
  });
  it("ONY-07: card, lock and grant belong to the step that asks (every row of it), all lookups tenant-scoped", async () => {
    await executeTool("paid_x", { q: "a" }, makeCtx());
    const named = [{ metadata: { path: ["paidAgentStep"], equals: "step-1" } }, { metadata: { path: ["paidAgentStep"], equals: "step-0" } }];
    const pending = approvalFindFirst.mock.calls.map((c) => c[0].where).filter((w: { status?: string }) => w.status === "PENDING");
    expect(pending).toHaveLength(2); // before the gates and again under the lock
    for (const w of pending) expect(w.OR.slice(0, 2)).toEqual(named);
    expect(approvalFindMany.mock.calls[0][0].where.OR.slice(0, 2)).toEqual(named);
    expect(txExec.mock.calls.flat()).toContain(`${hashOf({ q: "a" })}:0`);
    for (const m of [stepFindFirst, stepFindMany]) expect(m.mock.calls[0][0].where).toMatchObject({ runId: "run-1", run: { pipeline: { company: { tenantId: TENANT } } } });
  });
  it("ONY-07: a step that cannot be read: not run, no card, the call can be made again", async () => {
    stepFindFirst.mockResolvedValue(null);
    const r = await executeTool("paid_x", { q: "a" }, makeCtx());
    expect(r).toMatchObject({ status: "FAILED", paidRefused: true });
    expect(r.paidRefusedPermanent).toBeUndefined();
    expect(approvalCreate).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
  it("ONY-07: a run that waits opens a card only for a twin of an open card, and never runs", async () => {
    runFindFirst.mockResolvedValue({ status: "WAITING_APPROVAL" });
    const alone = await executeTool("paid_x", { q: "a" }, makeCtx());
    expect(alone).toMatchObject({ status: "FAILED", paidRefused: true });
    expect(approvalCreate).not.toHaveBeenCalled();
    // the same action is pending for another step: found only without the step filter
    approvalFindFirst.mockImplementation(async (a: { where: { status?: string; OR?: unknown } }) => (a.where.status === "PENDING" && !a.where.OR ? { id: "card-twin" } : null));
    const twin = await executeTool("paid_x", { q: "a" }, makeCtx());
    expect(twin).toMatchObject({ status: "PENDING_APPROVAL", approvalId: "card-1" });
    // a paused run has no such exception
    runFindFirst.mockResolvedValue({ status: "PAUSED" });
    expect(await executeTool("paid_x", { q: "a" }, makeCtx())).toMatchObject({ status: "FAILED", paidRefused: true });
    expect(handler).not.toHaveBeenCalled();
  });
  it("a DIFFERENT input never lands on the same card (the digest covers the whole input)", async () => {
    approvalFindFirst.mockImplementation(async (a: { where: { actionHash?: string; status?: string } }) => (a.where.status === "PENDING" && a.where.actionHash === hashOf({ q: "a" }) ? { id: "card-a" } : null));
    const a = await executeTool("paid_x", { q: "a" }, makeCtx());
    const b = await executeTool("paid_x", { q: "b" }, makeCtx());
    expect(a.approvalId).toBe("card-a");
    expect(b.approvalId).toBe("card-1");
    expect(approvalCreate).toHaveBeenCalledTimes(1);
    expect(approvalCreate.mock.calls[0][0].data.actionHash).toBe(hashOf({ q: "b" }));
  });
  it("one approval = one run: after the grant was spent there is no PENDING card, the same input asks again", async () => {
    // the grant is read twice by the first call (the lock-free probe, then the spend inside the transaction); afterwards it is gone
    const g = grant({}, "paid_x", { q: "a" });
    approvalFindMany.mockResolvedValueOnce([g]).mockResolvedValueOnce([g]).mockResolvedValue([]);
    const first = await executeTool("paid_x", { q: "a" }, makeCtx());
    expect(first.status).toBe("COMPLETED");
    const second = await executeTool("paid_x", { q: "a" }, makeCtx());
    expect(second.status).toBe("PENDING_APPROVAL");
    expect(approvalCreate).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("NOT for a non-paid approval-gated tool: no lookup, a card every time (unchanged)", async () => {
    approvalFindFirst.mockResolvedValue({ id: "card-existing" });
    const r = await executeTool("plain_x", input, makeCtx({ spend: undefined, sequential: undefined, autonomy: "SUPERVISED" }));
    expect(r.status).toBe("PENDING_APPROVAL");
    expect(r.approvalId).toBe("card-1");
    expect(approvalCreate).toHaveBeenCalledTimes(1);
  });
});

describe("A7 · a record read that reaches the read cap is 'unreadable' → refuse", () => {
  const adjustRows = (n: number) => Array.from({ length: n }, (_v, i) => ({ id: `a${i}`, action: "tool.spend.adjust", details: { spendId: "none", actualMicros: 0 } }));
  it("200 rows at the gate → refused, grant intact, nothing written", async () => {
    activityLogFindMany.mockResolvedValue(adjustRows(200));
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.paidRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(spendRows()).toHaveLength(0);
    expect(handler).not.toHaveBeenCalled();
  });
  it("199 rows → still readable, the call runs", async () => {
    activityLogFindMany.mockResolvedValue(adjustRows(199));
    expect((await executeTool("paid_x", input, makeCtx())).status).toBe("COMPLETED");
  });
  it("200 rows only under the lock (the pre-gate read was fine) → refused, grant intact", async () => {
    activityLogFindMany.mockResolvedValueOnce([]).mockResolvedValue(adjustRows(200));
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.paidRefused).toBe(true);
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("A8 · handler outcome mapping; the estimate always stays", () => {
  it("a handler that RETURNS {status:'FAILED'} → record 'failed', result FAILED (never 'completed'), estimate stays (no adjust row)", async () => {
    handler.mockResolvedValue({ status: "FAILED", error: "provider said no", costUsd: 0 });
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.error).toMatch(/provider said no/);
    expect(resultRows().map((d: { details: { outcome: string } }) => d.details.outcome)).toEqual(["failed"]);
    expect(activityLogCreate.mock.calls.some((c) => c[0].data.action === "tool.spend.adjust")).toBe(false);
    expect(toolCallCreate.mock.calls[0][0].data.status).toBe("FAILED");
  });
  it("a handler that RETURNS {status:'UNKNOWN'} → record 'unknown', result FAILED with 'outcome unknown', estimate stays", async () => {
    handler.mockResolvedValue({ status: "UNKNOWN" });
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.error).toMatch(/unknown/i);
    expect(resultRows().map((d: { details: { outcome: string } }) => d.details.outcome)).toEqual(["unknown"]);
    expect(activityLogCreate.mock.calls.some((c) => c[0].data.action === "tool.spend.adjust")).toBe(false);
  });
  it("a handler that returns a normal output → 'completed' (unchanged)", async () => {
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.status).toBe("COMPLETED");
    expect(resultRows().map((d: { details: { outcome: string } }) => d.details.outcome)).toEqual(["completed"]);
  });
  it("a timeout (TimeoutError) → 'unknown'; any other throw → 'failed' (unchanged)", async () => {
    handler.mockRejectedValueOnce(Object.assign(new Error("slow"), { name: "TimeoutError" }));
    await executeTool("paid_x", input, makeCtx());
    handler.mockRejectedValueOnce(new Error("boom"));
    await executeTool("paid_x", input, makeCtx());
    expect(resultRows().map((d: { details: { outcome: string } }) => d.details.outcome)).toEqual(["unknown", "failed"]);
  });
  it("a non-paid tool that returns {status:'FAILED'} is NOT remapped (flag-independent behaviour unchanged)", async () => {
    const free = { ...mkTool("free_x"), meta: { requiresApproval: false, riskLevel: "low" as const, moneyTouching: false } };
    handler.mockResolvedValue({ status: "FAILED" });
    const r = await executeTool("free_x", input, makeCtx({ spend: undefined, sequential: undefined, extraTools: new Map([["free_x", free as never]]) }));
    expect(r.status).toBe("COMPLETED");
  });
});
