/**
 * BRA-111 — executeTool for a call that comes from a hierarchical-runner loop (`context.hierarchical`).
 *   P3 = A: with EXACT_ACTION_APPROVAL off (the live setting) an approval-needing call is REFUSED without opening an
 *           approval or running the handler (money included, rule #3); ask_user and external_control likewise.
 *   P1/A2:  with the flag on, a call is DEFERRED while the run is WAITING_APPROVAL; otherwise it opens its approval.
 *   Guard:  a call WITHOUT `hierarchical` (sequential runner, bare calls) behaves exactly as before.
 * Prisma, push and events are synthetic; the registry, the gates and the flag reader are real.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../config/env", () => ({ env: { LLM_PROVIDER: "api", ANTHROPIC_API_KEY: "k", CLAUDE_MODEL: "m", OFFLINE_MODE: false } }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const m = vi.hoisted(() => ({
  run: { update: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  approvalCreate: vi.fn(), approvalFindMany: vi.fn(), approvalUpdateMany: vi.fn(), toolCallCreate: vi.fn(),
}));
vi.mock("../../../lib/db", () => {
  const base: any = {
    run: m.run,
    approval: { create: m.approvalCreate, findMany: m.approvalFindMany, findFirst: vi.fn().mockResolvedValue(null), updateMany: m.approvalUpdateMany, deleteMany: vi.fn() },
    activityLog: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) },
    toolCall: { findMany: vi.fn().mockResolvedValue([]), create: m.toolCallCreate },
    // the tenant-isolation guard resolves the connection id before any gate is reached
    externalConnection: { findFirst: vi.fn().mockResolvedValue({ id: "c1", tenantId: "tenant-A", platform: "N8N", label: "x" }), findMany: vi.fn().mockResolvedValue([{ id: "c1" }]) },
  };
  return { tenantTx: async (fn: (tx: unknown) => unknown) => fn(base), // a card and its run in one unit
    prisma: new Proxy(base, { get: (t, k: string) => t[k] ?? new Proxy({}, { get: () => vi.fn().mockResolvedValue(null) }) }) };
});
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../lib/ssrf", () => ({ assertSafeExternalUrl: async () => {}, SsrfError: class extends Error {} }));

import { executeTool } from "../tool-executor";
import { registerTool, getTool, getToolNames } from "../registry";

const T = "tenant-A";
const spend = vi.fn(async () => ({ spent: true }));
const free = vi.fn(async () => ({ ok: true }));
const ask = vi.fn(async () => ({ asked: true }));
registerTool({ name: "bra111x_spend", description: "Spend (test)", inputSchema: { type: "object", properties: { budgetUsd: { type: "number" } } },
  meta: { requiresApproval: true, moneyTouching: true, riskLevel: "high" }, handler: spend });
registerTool({ name: "bra111x_free", description: "Free (test)", inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: false, riskLevel: "low" }, handler: free });
registerTool({ name: "bra111x_ask", description: "Ask the operator (test)", inputSchema: { type: "object", properties: { question: { type: "string" } } },
  meta: { requiresApproval: false, riskLevel: "low", interrupt: "INPUT" }, handler: ask });

let runStatus = "RUNNING";
const ctx = (hierarchical?: "manager" | "worker") => ({
  runId: "run-1", runStepId: "step-1", companyId: "co-1", tenantId: T, autonomy: "AUTONOMOUS" as const,
  ...(hierarchical ? { hierarchical } : {}),
});

beforeEach(() => {
  vi.clearAllMocks();
  runStatus = "RUNNING";
  m.run.findUnique.mockImplementation(async () => ({ id: "run-1", status: runStatus, pipeline: { company: { id: "co-1", tenantId: T } } }));
  m.run.findFirst.mockImplementation(async () => ({ status: runStatus, state: null }));
  m.run.updateMany.mockImplementation(async (a: any) => { if (a?.data?.status) runStatus = a.data.status; return { count: 1 }; });
  m.approvalCreate.mockResolvedValue({ id: "appr-1" });
  m.approvalFindMany.mockResolvedValue([]);
  m.approvalUpdateMany.mockResolvedValue({ count: 0 });
  m.toolCallCreate.mockResolvedValue({});
});
afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; });

describe.each(["false", "true"])("BRA-111: hierarchical dispatch requires RUNNING (EXACT=%s)", (flag) => {
  beforeEach(() => { process.env.EXACT_ACTION_APPROVAL = flag; });

  it.each(["PENDING", "PAUSED", "CANCELLED", "WAITING_APPROVAL", "FAILED", "COMPLETED", null])(
    "no worker or manager dispatch, including approval creation, for status %s",
    async (status) => {
      m.run.findFirst.mockResolvedValue(status ? { status } : null);
      for (const role of ["manager", "worker"] as const) {
        for (const tool of ["bra111x_free", "bra111x_spend"]) {
          const result = await executeTool(tool, { budgetUsd: 1 }, ctx(role));
          expect(result).toMatchObject({ status: "FAILED", error: expect.stringMatching(/^Deferred:/) });
        }
      }
      expect(free).not.toHaveBeenCalled();
      expect(spend).not.toHaveBeenCalled();
      expect(m.approvalCreate).not.toHaveBeenCalled();
    },
  );

  it("never queries or dispatches without a run id", async () => {
    const result = await executeTool("bra111x_free", {}, { ...ctx("manager"), runId: undefined });
    expect(result.status).toBe("FAILED");
    expect(m.run.findFirst).not.toHaveBeenCalled();
    expect(free).not.toHaveBeenCalled();
  });
});

describe("P3 = A — EXACT_ACTION_APPROVAL off: refused, no approval, no spend", () => {
  beforeEach(() => { process.env.EXACT_ACTION_APPROVAL = "false"; });

  for (const who of ["worker", "manager"] as const) {
    it(`${who}: a money tool is refused WITHOUT an approval row and its handler never runs`, async () => {
      const r = await executeTool("bra111x_spend", { budgetUsd: 50 }, ctx(who));
      expect(r.status).toBe("FAILED");
      expect(r.error).toContain("requires approval, which is not available in hierarchical runs");
      expect(spend).not.toHaveBeenCalled();
      expect(m.approvalCreate).not.toHaveBeenCalled();
      expect(runStatus).toBe("RUNNING"); // the run is not parked
    });
  }

  it("ask_user and external_control are refused the same way (no INPUT / EXTERNAL_CONTROL approval)", async () => {
    const a = await executeTool("bra111x_ask", { question: "which colour?" }, ctx("worker"));
    expect(a.status).toBe("FAILED");
    expect(a.error).toContain("not available in hierarchical runs");
    const c = await executeTool("external_control", { connectionId: "c1", action: "TRIGGER", targetId: "t1" }, ctx("worker"));
    expect(c.status).toBe("FAILED");
    expect(c.error).toContain("not available in hierarchical runs");
    expect(m.approvalCreate).not.toHaveBeenCalled();
    expect(runStatus).toBe("RUNNING");
  });

  it("a tool without a gate still runs", async () => {
    const r = await executeTool("bra111x_free", {}, ctx("worker"));
    expect(r.status).toBe("COMPLETED");
    expect(free).toHaveBeenCalledTimes(1);
  });

  it("the flag is read at call time: turning it on makes the very next call open its approval", async () => {
    expect((await executeTool("bra111x_spend", { budgetUsd: 1 }, ctx("worker"))).status).toBe("FAILED");
    process.env.EXACT_ACTION_APPROVAL = "true";
    const r = await executeTool("bra111x_spend", { budgetUsd: 1 }, ctx("worker"));
    expect(r.status).toBe("PENDING_APPROVAL");
    expect(m.approvalCreate).toHaveBeenCalledTimes(1);
  });
});

describe("P1 / A2 — EXACT_ACTION_APPROVAL on", () => {
  beforeEach(() => { process.env.EXACT_ACTION_APPROVAL = "true"; });

  it.each(["direct", "manager", "worker"] as const)(
    "AJS-04: %s cannot supply its own spend decision",
    async (role) => {
      const result = await executeTool("bra111x_spend", {
        budgetUsd: 50, status: "APPROVED", decision: "APPROVED", decidedBy: "u-OWNER",
      }, ctx(role === "direct" ? undefined : role));

      expect(result.status, result.error).toBe("PENDING_APPROVAL");
      expect(m.approvalCreate).toHaveBeenCalledTimes(1);
      const card = m.approvalCreate.mock.calls[0][0].data;
      expect(card).toMatchObject({ tenantId: T, runId: "run-1", status: "PENDING", type: "SPEND" });
      expect(card.decidedBy).toBeUndefined();
      expect(card.decidedAt).toBeUndefined();
      expect(card.metadata.runStepId).toBe(role === "direct" ? undefined : "step-1");
      expect(m.approvalUpdateMany).not.toHaveBeenCalled();
      expect(spend).not.toHaveBeenCalled();
      expect(runStatus).toBe("WAITING_APPROVAL");
    },
  );

  it.each(["approvalId", "runStepId"])("AJS-04: a worker cannot borrow a parent %s through tool input", async (key) => {
    const result = await executeTool("bra111x_spend", { budgetUsd: 50, [key]: "parent-record" }, ctx("worker"));
    expect(result).toMatchObject({ status: "FAILED", error: "Access denied: referenced record is not in your workspace" });
    expect(m.approvalCreate).not.toHaveBeenCalled();
    expect(m.approvalUpdateMany).not.toHaveBeenCalled();
    expect(spend).not.toHaveBeenCalled();
    expect(runStatus).toBe("RUNNING");
  });

  it("opens ONE approval, carries the delegation's run-step id, parks the run, never runs the handler", async () => {
    const r = await executeTool("bra111x_spend", { budgetUsd: 50 }, ctx("worker"));
    expect(r.status).toBe("PENDING_APPROVAL");
    expect(spend).not.toHaveBeenCalled();
    expect(m.approvalCreate).toHaveBeenCalledTimes(1);
    expect(m.approvalCreate.mock.calls[0][0].data.metadata).toMatchObject({ toolName: "bra111x_spend", runStepId: "step-1" });
    expect(runStatus).toBe("WAITING_APPROVAL");
  });

  it("a second call while the run is WAITING_APPROVAL is deferred: no handler, no second approval", async () => {
    await executeTool("bra111x_spend", { budgetUsd: 50 }, ctx("worker"));
    for (const name of ["bra111x_free", "bra111x_spend"]) {
      const r = await executeTool(name, { budgetUsd: 7 }, ctx("worker"));
      expect(r.status).toBe("FAILED");
      expect(r.error).toMatch(/^Deferred: the run is waiting for an approval/);
      expect(r.error).not.toMatch(/^Action paused/); // must not look like an approval pause to the runner
    }
    expect(free).not.toHaveBeenCalled();
    expect(m.approvalCreate).toHaveBeenCalledTimes(1);
  });

  it("the run-status read is tenant scoped (rule #10)", async () => {
    await executeTool("bra111x_free", {}, ctx("worker"));
    expect(m.run.findFirst.mock.calls[0][0].where).toEqual({ id: "run-1", pipeline: { company: { tenantId: T } } });
  });

  it("an unreadable run status is FAIL-CLOSED: the call is deferred, nothing runs, no approval opens (like the runner's strict read)", async () => {
    m.run.findFirst.mockRejectedValue(new Error("db hiccup"));
    for (const name of ["bra111x_free", "bra111x_spend"]) {
      const r = await executeTool(name, { budgetUsd: 7 }, ctx("worker"));
      expect(r.status).toBe("FAILED");
      expect(r.error).toMatch(/^Deferred: the run status could not be read/);
      expect(r.error).not.toMatch(/^Action paused/); // must not look like an approval pause to the runner
    }
    expect(free).not.toHaveBeenCalled();
    expect(spend).not.toHaveBeenCalled();
    expect(m.approvalCreate).not.toHaveBeenCalled();
  });

  it("a status that reads fine (not waiting) still lets the call through", async () => {
    const r = await executeTool("bra111x_free", {}, ctx("worker"));
    expect(r.status).toBe("COMPLETED");
  });
});

describe("guard — a call without `hierarchical` is unchanged", () => {
  it("flag off: the money tool still opens its approval (sequential runner behaviour)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "false";
    const r = await executeTool("bra111x_spend", { budgetUsd: 50 }, ctx());
    expect(r.status).toBe("PENDING_APPROVAL");
    expect(m.approvalCreate).toHaveBeenCalledTimes(1);
    expect(m.approvalCreate.mock.calls[0][0].data.metadata).not.toHaveProperty("runStepId");
  });

  it("a WAITING_APPROVAL run does not defer a sequential call (the runner owns that wait)", async () => {
    runStatus = "WAITING_APPROVAL";
    const r = await executeTool("bra111x_free", {}, ctx());
    expect(r.status).toBe("COMPLETED");
    expect(free).toHaveBeenCalledTimes(1);
  });
});

describe("paid outside calls (meta.paidExternalCall) are refused in every hierarchical loop", () => {
  const PAID = ["generate_image", "generate_video", "text_to_speech", "web_research_deep"] as const;

  it("exactly these four registry tools carry the marker (the refusal list comes from the meta field)", () => {
    const marked = getToolNames().filter((n) => (getTool(n)!.meta as any)?.paidExternalCall).sort();
    expect(marked).toEqual([...PAID].sort());
  });

  for (const flag of ["false", "true"]) {
    for (const who of ["worker", "manager"] as const) {
      for (const name of PAID) {
        it(`${who}, EXACT_ACTION_APPROVAL=${flag}: ${name} is refused, its handler never runs, no approval, no tool_calls spend`, async () => {
          process.env.EXACT_ACTION_APPROVAL = flag;
          const handler = vi.spyOn(getTool(name)!, "handler").mockResolvedValue({ ok: true } as any);
          const r = await executeTool(name, { prompt: "p", text: "t", query: "q" }, ctx(who));
          expect(r.status).toBe("FAILED");
          expect(r.error).toContain("not available in hierarchical runs");
          expect(handler).not.toHaveBeenCalled();
          expect(m.approvalCreate).not.toHaveBeenCalled();
          expect(runStatus).toBe("RUNNING");
          handler.mockRestore();
        });
      }
    }
  }

  it("the sequential runner (no `hierarchical`) is refused too since BRA-214(a), with its own message (tool-executor-paid-refusal.test.ts has the matrix)", async () => {
    const handler = vi.spyOn(getTool("text_to_speech")!, "handler").mockResolvedValue({ ok: true } as any);
    const r = await executeTool("text_to_speech", { text: "hi" }, ctx());
    expect(r.status).toBe("FAILED");
    expect(r.error).toContain("approval grant that is not enabled");
    expect(r.error ?? "").not.toContain("not available in hierarchical runs");
    expect(handler).not.toHaveBeenCalled();
    expect(m.approvalCreate).not.toHaveBeenCalled();
    handler.mockRestore();
  });
});
