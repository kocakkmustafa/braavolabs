/**
 * BRA-111 — END-TO-END through the REAL hierarchical runner, REAL runAgentLoop / executeTool and REAL
 * governance engine: a delegated worker that calls an approval-gated (money) tool WITHOUT an approval
 *   - never executes the tool handler,
 *   - (flag on) opens exactly one SPEND approval, drives the run to WAITING_APPROVAL and stops; the runner
 *     never finalizes the run.
 * With EXACT_ACTION_APPROVAL on the worker then STOPS (P1); with it off (the live setting) the call is refused
 * without opening an approval and the run goes on (P3 = A).
 * Only prisma, the provider and push are synthetic. NOT covered: a real database, BullMQ, the approver UI.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../config/env", () => ({ env: { LLM_PROVIDER: "api", ANTHROPIC_API_KEY: "k", CLAUDE_MODEL: "m", OFFLINE_MODE: false } }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const m = vi.hoisted(() => ({
  agentFindFirst: vi.fn(), agentFindUnique: vi.fn(), agentFindMany: vi.fn(), aiCfgFindMany: vi.fn(), tenantFindUnique: vi.fn(),
  run: { update: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  runStep: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  approvalCreate: vi.fn(), toolCallCreate: vi.fn(),
}));
vi.mock("../../../lib/db", () => {
  const base: any = {
    agent: { findFirst: m.agentFindFirst, findUnique: m.agentFindUnique, findMany: m.agentFindMany },
    run: { ...m.run, findFirst: (a: any) => (a?.include?.steps ? m.run.findUnique(a) : m.run.findFirst(a)) }, runStep: m.runStep,
    approval: { create: m.approvalCreate, findMany: vi.fn().mockResolvedValue([]), findFirst: vi.fn().mockResolvedValue(null), updateMany: vi.fn().mockResolvedValue({ count: 0 }), deleteMany: vi.fn() },
    activityLog: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) },
    toolCall: { findMany: vi.fn().mockResolvedValue([]), create: m.toolCallCreate },
    userAIConfig: { findMany: m.aiCfgFindMany, findUnique: vi.fn(), upsert: vi.fn() },
    tenant: { findUnique: m.tenantFindUnique },
  };
  return {
    tenantTx: (fn: (tx: unknown) => unknown) => fn({
      ...base,
      $queryRaw: async () => [{ retryCount: 0 }],
      runStep: m.runStep,
    }),
    prisma: new Proxy(base, { get: (t, k: string) => t[k] ?? new Proxy({}, { get: () => vi.fn().mockResolvedValue(null) }) }) };
});
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../lib/ssrf", () => ({ assertSafeExternalUrl: async () => {}, SsrfError: class extends Error {} }));
vi.mock("../../../lib/encryption", () => ({ decryptForTenant: vi.fn((b: string) => b.replace("enc:", "")), encryptForTenant: vi.fn() }));
vi.mock("../../../services/trial-llm", () => ({ tryConsumeTrialRun: vi.fn(), commitTrialRun: vi.fn(), refundTrialReservation: vi.fn() }));
const chat = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", async (orig) => ({
  ...(await orig<typeof import("../../../services/ai-client")>()),
  chatCompletion: (...a: unknown[]) => chat(...a),
}));

import { processHierarchicalRun } from "../hierarchical-runner";
import { registerTool } from "../../agent/registry";

const T = "tenant-A";
const resp = (over: object) => ({ content: "", inputTokens: 1, outputTokens: 1, model: "llama-3.3-70b-versatile", provider: "GROQ", stopReason: "stop", ...over });
const spendHandler = vi.fn(async () => ({ spent: true }));
const call = (id: string, name: string, args: object) => ({ id, name, argumentsJson: JSON.stringify(args) });

let runStatus = "RUNNING";
registerTool({
  name: "bra111_spend",
  description: "Spend money (test)",
  inputSchema: { type: "object", properties: { budgetUsd: { type: "number" } } },
  meta: { requiresApproval: true, moneyTouching: true, riskLevel: "high" },
  handler: spendHandler,
});

const otherHandler = vi.fn(async () => ({ other: true }));
registerTool({
  name: "bra111_other",
  description: "Registered tool that the worker was NOT given (test)",
  inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: false, riskLevel: "low" },
  handler: otherHandler,
});

beforeEach(() => {
  vi.clearAllMocks();
  runStatus = "RUNNING";
  m.aiCfgFindMany.mockResolvedValue([{
    id: "cfg", tenantId: T, provider: "GROQ", model: "llama-3.3-70b-versatile", encryptedApiKey: "enc:k",
    baseUrl: null, isDefault: true, fallbackOrder: null, allowSystemFallback: false, createdAt: new Date(2026, 0, 1),
  }]);
  m.tenantFindUnique.mockResolvedValue({ plan: "PRO" });
  m.agentFindUnique.mockImplementation(async ({ where }: any) =>
    where.id === "mgr-1"
      ? { id: "mgr-1", companyId: "co-1", name: "Mgr", systemPrompt: "mgr", tools: [], model: null, autonomy: "BALANCED" }
      // AUTONOMOUS: routine tools would not pause, but a money tool is gated regardless (CLAUDE.md rule #3).
      : { id: where.id, companyId: "co-1", name: "Worker", systemPrompt: "w", tools: ["bra111_spend"], model: null, autonomy: "AUTONOMOUS" });
  m.agentFindFirst.mockResolvedValue({ id: "worker-1" });
  m.agentFindMany.mockResolvedValue([]);
  m.run.update.mockResolvedValue({});
  m.run.findFirst.mockImplementation(async () => ({ status: runStatus, state: null }));
  m.run.updateMany.mockImplementation(async (a: any) => {
    if (a?.data?.status) runStatus = a.data.status;
    return { count: 1 };
  });
  m.run.findUnique.mockImplementation(async () => ({
    id: "run-1", status: runStatus, budgetUsd: null, jobBudget: null, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null, steps: [],
    pipeline: { company: { id: "co-1", tenantId: T } },
  }));
  m.runStep.create.mockResolvedValue({ id: "rs" }); m.runStep.findMany.mockResolvedValue([]);
  m.runStep.update.mockResolvedValue({}); m.runStep.findFirst.mockImplementation(async (q: any) => q?.where?.name === "manager:dispatch" ? null : { id: "rs" });
  m.approvalCreate.mockResolvedValue({ id: "appr-1" });
  m.toolCallCreate.mockResolvedValue({});
});
afterEach(() => { delete process.env.EXACT_ACTION_APPROVAL; });

async function runScenario() {
  let n = 0;
  chat.mockReset().mockImplementation(async () => {
    n++;
    switch (n) {
      case 1: return resp({ stopReason: "tool_calls", toolCalls: [call("d1", "delegate", { agentId: "worker-1", task: "buy ads" })] });
      case 2: return resp({ stopReason: "tool_calls", toolCalls: [call("s1", "bra111_spend", { budgetUsd: 50 })] }); // worker
      case 3: return resp({ content: "waiting for approval" }); // worker final
      case 4: return resp({ stopReason: "tool_calls", toolCalls: [call("d2", "delegate", { agentId: "worker-1", task: "buy more ads" })] }); // manager
      default: return resp({ content: "done" }); // manager final
    }
  });
  await processHierarchicalRun({
    runId: "run-1", tenantId: T,
    pipeline: { id: "p", companyId: "co-1", managerAgentId: "mgr-1", maxDelegationDepth: 3, steps: [] } as never,
    input: "go",
  });
}

const terminalWrites = () => m.run.updateMany.mock.calls.map((c: any) => c[0]?.data?.status).filter((s: string) => s === "FAILED" || s === "COMPLETED");
const delegateRows = () => m.runStep.create.mock.calls.filter((c: any) => String(c[0]?.data?.name ?? "").startsWith("delegate:"));

describe("stored tool lists at hierarchical dispatch", () => {
  it.each(["delegate", null, 42, false, { name: "delegate" }])("rejects invalid manager configuration (#%#)", async tools => {
    m.agentFindUnique.mockResolvedValueOnce({ id: "mgr-1", companyId: "co-1", systemPrompt: "mgr", tools });
    await runScenario();
    expect(chat).not.toHaveBeenCalled();
    expect(terminalWrites()).toContain("FAILED");
    expect(JSON.stringify(m.runStep.update.mock.calls)).toContain("Invalid stored agent tool list");
  });

  it("records a malformed worker without dispatching its turn", async () => {
    m.agentFindUnique.mockResolvedValueOnce({ id: "mgr-1", companyId: "co-1", systemPrompt: "mgr", tools: [] })
      .mockResolvedValueOnce({ id: "worker-1", companyId: "co-1", name: "Worker", systemPrompt: "worker-secret", tools: "bra111_spend" });
    await runScenario();
    expect(JSON.stringify(chat.mock.calls)).not.toContain("worker-secret");
    expect(m.runStep.update.mock.calls.some(([q]) =>
      q.data.status === "FAILED" && q.data.error === "Invalid stored agent tool list")).toBe(true);
    expect(spendHandler).not.toHaveBeenCalled();
  });
});

// BRA-111 P1 (flag ON): the worker stops at the approval; nothing else runs until it is decided.
describe("approval-gated tool in a delegated worker (EXACT_ACTION_APPROVAL=true)", () => {
  beforeEach(() => { process.env.EXACT_ACTION_APPROVAL = "true"; });

  it("tool does NOT run without approval; one SPEND approval; run → WAITING_APPROVAL", async () => {
    await runScenario();
    expect(spendHandler).not.toHaveBeenCalled();
    expect(m.approvalCreate).toHaveBeenCalledTimes(1);
    expect(m.approvalCreate.mock.calls[0][0].data).toMatchObject({ runId: "run-1", tenantId: T, type: "SPEND", status: "PENDING" });
    expect(runStatus).toBe("WAITING_APPROVAL");
    // the approval carries the gated tool's name (the worker's call really reached the executor's gate)
    expect(m.approvalCreate.mock.calls[0][0].data.metadata).toMatchObject({ toolName: "bra111_spend" });
    // ...and the delegation's own run-step, so a resumed run finds ITS decisions (P2)
    expect(m.approvalCreate.mock.calls[0][0].data.metadata).toMatchObject({ runStepId: "rs" });
  });

  it("the worker STOPS at the approval (no further turn), the manager starts nothing new, the run is not finalized", async () => {
    await runScenario();
    expect(delegateRows()).toHaveLength(1); // only the first delegation ever got a step
    expect(chat.mock.calls.length).toBe(2); // manager (delegates), worker (gated call); no worker-final, no manager turn
    expect(terminalWrites()).toEqual([]);
    // the delegation row is parked PENDING, keeping its transcript for the resume
    const parked = m.runStep.update.mock.calls.map((c: any) => c[0]?.data).find((d: any) => d?.status === "PENDING");
    expect(parked).toBeDefined();
    expect(parked).not.toHaveProperty("transcript");
  });
});

// BRA-111 P3 = A (flag OFF, the live setting): an approval-needing call is refused WITHOUT opening an approval;
// the run goes on, exactly like the pre-BRA-111 hierarchical runner did.
describe("approval-gated tool in a delegated worker (EXACT_ACTION_APPROVAL=false)", () => {
  beforeEach(() => { process.env.EXACT_ACTION_APPROVAL = "false"; });

  it("money tool is refused, no approval row, no spend, the run is NOT parked", async () => {
    await runScenario();
    expect(spendHandler).not.toHaveBeenCalled();
    expect(m.approvalCreate).not.toHaveBeenCalled();
    expect(runStatus).not.toBe("WAITING_APPROVAL");
    // the refusal text reached the worker model on its next turn
    expect(JSON.stringify(chat.mock.calls[2])).toContain("requires approval, which is not available in hierarchical runs");
  });

  it("the worker's loop and the manager's plan continue after the refusal", async () => {
    await runScenario();
    expect(chat.mock.calls.length).toBeGreaterThanOrEqual(5); // manager, worker, worker-final, manager (2nd delegate), ...
    expect(delegateRows()).toHaveLength(2); // the second delegation is allowed: nothing is waiting
  });
});

describe("tool allowlist survives governance (the worker may call ONLY the tools it was given)", () => {
  async function workerCalls(toolName: string) {
    let n = 0;
    chat.mockReset().mockImplementation(async () => {
      n++;
      if (n === 1) return resp({ stopReason: "tool_calls", toolCalls: [call("d1", "delegate", { agentId: "worker-1", task: "go" })] });
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("x1", toolName, { agentId: "worker-1", task: "nested" })] }); // worker
      if (n === 3) return resp({ content: "worker done" });
      return resp({ content: "manager done" });
    });
    await processHierarchicalRun({
      runId: "run-1", tenantId: T,
      pipeline: { id: "p", companyId: "co-1", managerAgentId: "mgr-1", maxDelegationDepth: 3, steps: [] } as never,
      input: "go",
    });
  }

  // The worker's turn really ran (manager, worker, worker-final, manager-final) and the refusal text reached the model.
  const expectRefusedInWorkerTurn = () => {
    expect(chat.mock.calls.length).toBe(4);
    expect(JSON.stringify(chat.mock.calls[2])).toContain("is not in this agent's allowed tool list");
  };

  it("a registered tool outside the worker's list is refused, its handler never runs", async () => {
    await workerCalls("bra111_other");
    expect(otherHandler).not.toHaveBeenCalled();
    expectRefusedInWorkerTurn();
  });

  it("a worker cannot call `delegate` unless it was given it (no nested delegation, no second delegate step)", async () => {
    await workerCalls("delegate");
    expect(delegateRows()).toHaveLength(1);
    expectRefusedInWorkerTurn();
  });
});
