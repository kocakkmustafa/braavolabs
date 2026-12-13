/**
 * BRA-227 PR-4a r2 — R3: a database error while looking for a grant (the cheap probe before the reservation transaction) is a
 * TEMPORARY refusal ("not run", `paidRefused`, never permanent) — not "ran and failed". An input that cannot be hashed stays a
 * permanent refusal (no `paidRefused`). Same fake database as paid-core.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
      run: { findFirst: (...a: unknown[]) => runFindFirst(...a), updateMany: async () => ({ count: 1 }) },
      activityLog,
      toolCall: { create: (...a: unknown[]) => toolCallCreate(...a), count: (...a: unknown[]) => toolCallCount(...a) },
      company: { findFirst: vi.fn() },
      $executeRaw: (...a: unknown[]) => txExec(...a),
      $queryRaw: (...a: unknown[]) => txQuery(...a),
    },
    tenantTx: (fn: (tx: unknown) => unknown) => transaction(fn, { $executeRaw: txExec, $queryRaw: txQuery, activityLog, approval }),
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

describe("R3 · a database error before the reservation is a temporary refusal", () => {
  it("model path: the grant probe throws → paidRefused (temporary), 'not run' text, handler not called, nothing spent or written", async () => {
    approvalFindMany.mockRejectedValue(new Error("connection reset"));
    const r = await executeTool("paid_x", input, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.paidRefused).toBe(true);
    expect(r.paidRefusedPermanent).toBeUndefined();
    expect(r.error).toMatch(/not run/i);
    expect(r.error).not.toMatch(/failed after|ran and/i);
    expect(handler).not.toHaveBeenCalled();
    expect(approvalUpdateMany).not.toHaveBeenCalled();
    expect(spendRows()).toHaveLength(0);
  });
  it("replay path: the grant probe throws → paidRefused (temporary), NOT replayRefused", async () => {
    approvalFindMany.mockRejectedValue(new Error("connection reset"));
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-1" }));
    expect(r.paidRefused).toBe(true);
    expect(r.paidRefusedPermanent).toBeUndefined();
    expect(r.replayRefused).toBeUndefined();
    expect(handler).not.toHaveBeenCalled();
  });
  it("an input that cannot be hashed is STILL refused permanently-by-shape: no paidRefused, 'cannot be bound' text", async () => {
    const r = await executeTool("paid_x", { q: 10n }, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.paidRefused).toBeUndefined();
    expect(r.error).toMatch(/cannot be bound/i);
    expect(handler).not.toHaveBeenCalled();
  });
});
