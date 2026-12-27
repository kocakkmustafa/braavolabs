/**
 * BRA-315: a tool whose handler already RETURNED has run. If the call record (tool_calls) cannot be written afterwards, the
 * result must still say the action ran (never "failed, retry"), the spend must be settled once, and the handler must not run twice.
 * A handler that throws keeps the old behaviour; if the failed-call record also cannot be written, the original error is returned.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
// Who may still decide is not the matter here: decider-right.test.ts and db/approver-right-lost.db.test.ts.
vi.mock("../../approval/decider-right", async (original) => ({ ...await original<typeof import("../../approval/decider-right")>(), deciderStands: async () => true }));

const approvalFindMany = vi.hoisted(() => vi.fn());
const approvalFindFirst = vi.hoisted(() => vi.fn());
const approvalUpdateMany = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const activityLogFindMany = vi.hoisted(() => vi.fn());
const runFindFirst = vi.hoisted(() => vi.fn());
const toolCallCreate = vi.hoisted(() => vi.fn());
const txExec = vi.hoisted(() => vi.fn());
const txQuery = vi.hoisted(() => vi.fn());
const loggerError = vi.hoisted(() => vi.fn());
const LIMITS = vi.hoisted(() => ({}) as Record<string, number>);

vi.mock("../../../lib/db", () => {
  const activityLog = { create: (...a: unknown[]) => activityLogCreate(...a), findMany: (...a: unknown[]) => activityLogFindMany(...a) };
  const approval = {
    create: vi.fn(),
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
      toolCall: { create: (...a: unknown[]) => toolCallCreate(...a), count: vi.fn().mockResolvedValue(0) },
      company: { findFirst: vi.fn() },
      $executeRaw: (...a: unknown[]) => txExec(...a),
      $queryRaw: (...a: unknown[]) => txQuery(...a),
    },
    tenantTx: (fn: (tx: unknown) => unknown) => fn({ $executeRaw: txExec, $queryRaw: txQuery, activityLog, approval }),
  };
});
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: (...a: unknown[]) => loggerError(...a) } }));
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
const mkTool = (name: string, paid: boolean) => ({
  name,
  description: "test tool",
  inputSchema: { type: "object", properties: { q: { type: "string" } } },
  meta: paid
    ? { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true, estimateCostUsd: () => 0.25 }
    : { requiresApproval: false, riskLevel: "low" as const, moneyTouching: false },
  handler: (i: unknown) => handler(i),
});
const paidTool = mkTool("paid_x", true);
const freeTool = mkTool("free_x", false);
const input = { q: "hello" };
const dbNow = new Date();

function makeCtx(over: Record<string, unknown> = {}) {
  const spend = createPaidSpend({ limitMicros: 1_000_000, seedMicros: 0, loopLlmMicros: () => 0, onCharge: () => {} });
  return {
    runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: TENANT, autonomy: "AUTONOMOUS" as const,
    extraTools: new Map([[paidTool.name, paidTool as never], [freeTool.name, freeTool as never]]),
    spend, sequential: true,
    ...over,
  } as never;
}
function grant() {
  const hash = computeActionHash({ tenantId: TENANT, runId: "run-1", type: "SPEND", toolName: "paid_x", input, amountUsd: 0.25 });
  return {
    id: "ap-1", runId: "run-1", tenantId: TENANT, status: "APPROVED", nonce: "n", actionHash: hash,
    expiresAt: new Date(dbNow.getTime() + 60 * MIN), consumedAt: null, decidedAt: new Date(dbNow.getTime() - 5 * MIN),
  };
}
const resultRows = () => activityLogCreate.mock.calls.map((c) => c[0].data).filter((d: { action: string }) => d.action === "tool.spend.result");
const recordLogged = () => loggerError.mock.calls.some((c) => /could not be written/.test(String(c[1])));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
  for (const k of Object.keys(LIMITS)) delete LIMITS[k];
  LIMITS.paid_x = 3;
  handler.mockResolvedValue({ ok: true });
  approvalFindMany.mockImplementation(async () => [grant()]);
  approvalFindFirst.mockResolvedValue(null);
  approvalUpdateMany.mockResolvedValue({ count: 1 });
  activityLogCreate.mockImplementation(async () => ({ id: "row" }));
  activityLogFindMany.mockResolvedValue([]);
  runFindFirst.mockResolvedValue({ status: "RUNNING" });
  toolCallCreate.mockResolvedValue({ id: "tc-1" });
  txExec.mockResolvedValue(0);
  txQuery.mockImplementation(async () => [{ status: "RUNNING", now: dbNow, recent: 0 }]);
});

describe("BRA-315 · the action ran but its record cannot be written", () => {
  it("(i) free tool: handler ok, tool_calls write throws -> COMPLETED (not FAILED), handler once, error logged", async () => {
    toolCallCreate.mockRejectedValue(new Error("db down"));
    const r = await executeTool("free_x", input, makeCtx());
    expect(r.status).toBe("COMPLETED");
    expect(r.output).toEqual({ ok: true });
    expect(r.error).toBeUndefined();
    expect(r.toolCallId).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(toolCallCreate).toHaveBeenCalledTimes(1);
    expect(recordLogged()).toBe(true);
  });

  it("(ii) paid tool: handler ok, record throws -> settled exactly once as completed, result is not failed", async () => {
    toolCallCreate.mockRejectedValue(new Error("db down"));
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-1" }));
    expect(r.status).toBe("COMPLETED");
    expect(handler).toHaveBeenCalledTimes(1);
    const rows = resultRows();
    expect(rows).toHaveLength(1);
    expect(JSON.stringify(rows[0])).not.toMatch(/"failed"/);
    expect(recordLogged()).toBe(true);
  });

  it("(ii-b) paid handler that RETURNS failed + record throws -> still FAILED with its own error, settled once", async () => {
    handler.mockResolvedValue({ status: "FAILED", error: "provider said no" });
    toolCallCreate.mockRejectedValue(new Error("db down"));
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-1" }));
    expect(r.status).toBe("FAILED");
    expect(r.error).toBe("provider said no");
    expect(r.outcomeUnknown).toBeUndefined();
    expect(JSON.stringify(resultRows()[0])).toMatch(/failed/);
    expect(resultRows()).toHaveLength(1);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(recordLogged()).toBe(true);
  });

  it("(ii-c) paid handler that RETURNS unknown + record throws -> FAILED with outcomeUnknown true, settled once as unknown, error logged", async () => {
    handler.mockResolvedValue({ status: "UNKNOWN", error: "no answer in time" });
    toolCallCreate.mockRejectedValue(new Error("db down"));
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-1" }));
    expect(r.status).toBe("FAILED");
    expect(r.outcomeUnknown).toBe(true);
    expect(r.error).toMatch(/unknown/);
    expect(r.toolCallId).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
    expect(resultRows()).toHaveLength(1);
    expect(JSON.stringify(resultRows()[0])).toMatch(/unknown/);
    expect(recordLogged()).toBe(true);
  });

  it("(iii) replay of an approved call: the grant is spent once, the handler runs once, the result says it ran", async () => {
    toolCallCreate.mockRejectedValue(new Error("db down"));
    const r = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-1" }));
    expect(r.status).toBe("COMPLETED");
    expect(r.replayRefused).toBeUndefined();
    expect(approvalUpdateMany).toHaveBeenCalledTimes(1);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("(iv) handler throws -> unchanged: FAILED with the error, failed record written, paid spend settled as failed", async () => {
    handler.mockRejectedValue(new Error("boom"));
    const free = await executeTool("free_x", input, makeCtx());
    expect(free.status).toBe("FAILED");
    expect(free.error).toBe("boom");
    expect(free.toolCallId).toBe("tc-1");
    expect(toolCallCreate.mock.calls[0][0].data.status).toBe("FAILED");
    expect(loggerError.mock.calls.some((c) => /Tool execution failed/.test(String(c[1])))).toBe(true);

    handler.mockClear();
    const paid = await executeTool("paid_x", input, makeCtx({ replayApproved: true, replayApprovalId: "ap-1" }));
    expect(paid.status).toBe("FAILED");
    expect(paid.error).toBe("boom");
    expect(resultRows()).toHaveLength(1);
    expect(JSON.stringify(resultRows()[0])).toMatch(/failed/);
  });

  it("(v) handler throws AND the failed-call record also throws -> the original error is returned, record error logged", async () => {
    handler.mockRejectedValue(new Error("boom"));
    toolCallCreate.mockRejectedValue(new Error("db down"));
    const r = await executeTool("free_x", input, makeCtx());
    expect(r.status).toBe("FAILED");
    expect(r.error).toBe("boom");
    expect(r.toolCallId).toBeUndefined();
    expect(loggerError.mock.calls.some((c) => /record could not be written/.test(String(c[1])))).toBe(true);
  });
});
