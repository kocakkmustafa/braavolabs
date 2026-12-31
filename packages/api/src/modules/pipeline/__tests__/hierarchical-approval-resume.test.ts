/**
 * BRA-111 P2 + P4 + P4b — TWO ATTEMPTS through the REAL hierarchical runner, REAL runAgentLoop / executeTool and the
 * REAL exact-action grant (EXACT_ACTION_APPROVAL on). A worker runs a free tool, then asks for an approval-gated
 * (money) tool; the run parks. After the decision the run is re-queued (attempt 2) and must
 *   - continue the SAME delegation row from its checkpoint (no new row, the free tool does NOT run again),
 *   - run the approved tool exactly once (the single-use grant is spent, no second approval),
 *   - tell the model the decision (APPROVED / REJECTED),
 *   - count every call once: run cost = the sum of all provider calls of both attempts, manager included.
 * Only prisma (an in-memory store), the provider and push are synthetic. NOT covered: a real database, BullMQ, the
 * approver UI, the decide endpoint (it flips the approval row; the test does the same by hand).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Who may still decide is not the matter here: decider-right.test.ts and db/approver-right-lost.db.test.ts.
vi.mock("../../approval/decider-right", async (original) => ({ ...await original<typeof import("../../approval/decider-right")>(), deciderStands: async () => true }));

vi.mock("../../../config/env", () => ({ env: { LLM_PROVIDER: "api", ANTHROPIC_API_KEY: "k", CLAUDE_MODEL: "m", OFFLINE_MODE: false } }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const m = vi.hoisted(() => ({
  agentFindFirst: vi.fn(), agentFindUnique: vi.fn(), agentFindMany: vi.fn(), aiCfgFindMany: vi.fn(), tenantFindUnique: vi.fn(),
  run: { update: vi.fn(), findUnique: vi.fn(), findFirst: vi.fn(), updateMany: vi.fn() },
  runStep: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn(), findMany: vi.fn() },
  approvalCreate: vi.fn(), approvalFindMany: vi.fn(), approvalUpdateMany: vi.fn(), toolCallCreate: vi.fn(), ledgerFindFirst: vi.fn(),
}));
vi.mock("../../approval/grant-clock", () => ({ grantClock: async () => new Date() }));
vi.mock("../../../lib/db", () => {
  const base: any = {
    agent: { findFirst: m.agentFindFirst, findUnique: m.agentFindUnique, findMany: m.agentFindMany },
    run: { ...m.run, findFirst: (a: any) => (a?.include?.steps ? m.run.findUnique(a) : m.run.findFirst(a)) }, runStep: m.runStep,
    approval: { count: vi.fn().mockResolvedValue(0), create: m.approvalCreate, findMany: m.approvalFindMany, findFirst: vi.fn().mockResolvedValue(null), updateMany: m.approvalUpdateMany, deleteMany: vi.fn() },
    activityLog: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) },
    toolCall: { findMany: vi.fn().mockResolvedValue([]), create: m.toolCallCreate },
    userAIConfig: { findMany: m.aiCfgFindMany, findUnique: vi.fn(), upsert: vi.fn() },
    tenant: { findUnique: m.tenantFindUnique },
    handoffLedger: { findFirst: m.ledgerFindFirst, update: vi.fn().mockResolvedValue({}) },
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
const localChat = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude-local", () => ({ runLocalAgentLoop: localChat }));
const chat = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", async (orig) => ({
  ...(await orig<typeof import("../../../services/ai-client")>()),
  // The live messages array grows on later turns. Snapshot the actual request.
  chatCompletion: (config: unknown, prompt: string, messages: unknown, ...rest: unknown[]) =>
    chat(config, prompt, structuredClone(messages), ...rest),
}));

const savedNote = vi.hoisted(() => vi.fn(async (_step: { runStepId: string }) => ""));
vi.mock("../../memory/prompt-memory", () => ({ savedMemoryNote: savedNote }));

import { buildResumeGuidance, processHierarchicalRun } from "../hierarchical-runner";
import { registerTool } from "../../agent/registry";
import { env } from "../../../config/env";
import { PARK_WAIT } from "../approval-resume";
import * as heartbeat from "../../run/heartbeat";

const T = "tenant-A";
// Every provider call has the same token counts, so every call costs the same amount `c`.
const resp = (over: object) => ({ content: "", inputTokens: 100_000, outputTokens: 10_000, model: "llama-3.3-70b-versatile", provider: "GROQ", stopReason: "stop", ...over });
const call = (id: string, name: string, args: object) => ({ id, name, argumentsJson: JSON.stringify(args) });

const freeHandler = vi.fn(async () => ({ drafted: true }));
const spendHandler = vi.fn(async () => ({ spent: true }));
registerTool({ name: "bra111r_free", description: "Side effect without a gate (test)", inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: false, riskLevel: "low" }, handler: freeHandler });
registerTool({ name: "bra111r_spend", description: "Spend money (test)", inputSchema: { type: "object", properties: { budgetUsd: { type: "number" } } },
  meta: { requiresApproval: true, moneyTouching: true, riskLevel: "high" }, handler: spendHandler });

// ── in-memory store behind the prisma mock ──
let runStatus = "RUNNING";
let steps: any[] = [];
let approvals: any[] = [];
let runCost = 0;
let terminal: any = null;
let stepSeq = 0;
// Tenant scope (rule #10): every run / run-step predicate the runner issues must carry the owning tenant. `unscoped`
// collects the calls that do not; a predicate naming ANOTHER tenant matches nothing (read → null, write → P2025).
let unscoped: string[] = [];
const scopeOf = (w: any): string | undefined => w?.run?.pipeline?.company?.tenantId ?? w?.pipeline?.company?.tenantId;
function checkScope(op: string, w: any): boolean {
  const t = scopeOf(w);
  if (t === undefined) {
    // Caller = first non-test frame inside src/modules (the function that issued the query).
    const frame = (new Error().stack ?? "").split("\n").find((l) => l.includes("/src/modules/") && !l.includes("__tests__")) ?? "";
    unscoped.push(`${op} <- ${frame.trim().split(" ")[1] ?? "?"}`);
    return true;
  }
  return t === T;
}

beforeEach(() => {
  vi.clearAllMocks();
  process.env.EXACT_ACTION_APPROVAL = "true";
  runStatus = "RUNNING"; steps = []; approvals = []; runCost = 0; terminal = null; stepSeq = 0; unscoped = [];
  m.aiCfgFindMany.mockResolvedValue([{
    id: "cfg", tenantId: T, provider: "GROQ", model: "llama-3.3-70b-versatile", encryptedApiKey: "enc:k",
    baseUrl: null, isDefault: true, fallbackOrder: null, allowSystemFallback: false, createdAt: new Date(2026, 0, 1),
  }]);
  m.tenantFindUnique.mockResolvedValue({ plan: "PRO" });
  m.agentFindUnique.mockImplementation(async ({ where }: any) =>
    where.id === "mgr-1"
      ? { id: "mgr-1", companyId: "co-1", name: "Mgr", systemPrompt: "mgr", tools: ["bra111r_spend"], model: null, autonomy: "BALANCED" }
      : { id: where.id, companyId: "co-1", name: "Worker", systemPrompt: "w", tools: ["bra111r_free", "bra111r_spend", "ask_user"], model: null, autonomy: "AUTONOMOUS" });
  m.agentFindFirst.mockResolvedValue({ id: "worker-1" });
  m.agentFindMany.mockResolvedValue([]);
  m.run.update.mockResolvedValue({});
  m.run.findFirst.mockImplementation(async (a: any) => {
    if (!checkScope("run.findFirst", a?.where)) return null;
    const filter = a?.select?.handoffs?.where;
    const open = filter?.tenantId === T && filter.status === "OPEN" ? await m.ledgerFindFirst() : null;
    return { status: runStatus, state: null, costUsd: runCost, handoffs: open ? [open] : [] };
  });
  m.run.updateMany.mockImplementation(async (a: any) => {
    if (!checkScope("run.updateMany", a?.where)) return { count: 0 };
    if (a?.data?.status) runStatus = a.data.status;
    if (a?.data?.costUsd !== undefined) runCost = Math.max(runCost, Number(a.data.costUsd));
    if (a?.data?.status === "COMPLETED" || a?.data?.status === "FAILED") terminal = { ...a.data, costUsd: runCost };
    return { count: 1 };
  });
  m.run.findUnique.mockImplementation(async () => ({
    id: "run-1", status: runStatus, budgetUsd: null, jobBudget: null, tenantId: null, workspaceId: null, retryCount: 0, startedAt: null, steps: [],
    pipeline: { company: { id: "co-1", tenantId: T } },
  }));
  m.runStep.create.mockImplementation(async ({ data }: any) => { const row = { id: `rs-${++stepSeq}`, ...data }; steps.push(row); return { id: row.id }; });
  m.runStep.update.mockImplementation(async ({ where, data }: any) => {
    if (!checkScope("runStep.update", where)) throw new Error("P2025: record to update not found (another tenant's row)");
    const r = steps.find((s) => s.id === where.id); if (r) Object.assign(r, data); return {};
  });
  // The turn checkpoint is a tenant-bound updateMany (BRA-225): a foreign tenant's predicate matches nothing (count 0).
  m.runStep.updateMany.mockImplementation(async ({ where, data }: any) => {
    if (!checkScope("runStep.updateMany", where)) return { count: 0 };
    const r = steps.find((s) => s.id === where.id);
    if (!r || (where.status && r.status !== where.status) ||
        (where.startedAt && r.startedAt?.getTime() !== where.startedAt.getTime())) return { count: 0 };
    Object.assign(r, data); return { count: 1 };
  });
  m.runStep.findFirst.mockImplementation(async ({ where }: any) => {
    if (!checkScope("runStep.findFirst", where)) return null;
    const row = [...steps].reverse().find((s) =>
      ["id", "runId", "stepIndex", "name", "status"].every((key) => where[key] === undefined || where[key] === s[key]) &&
      (!where.startedAt || where.startedAt.getTime() === s.startedAt?.getTime()));
    return row ? { ...row } : null;
  });
  m.runStep.findMany.mockImplementation(async (a: any) => {
    const w = a?.where ?? {};
    return steps
      .filter((s) => (w.name?.startsWith ? String(s.name).startsWith(w.name.startsWith) : true) && (w.status ? s.status === w.status : true))
      .map((s) => ({ ...s }));
  });
  m.approvalCreate.mockImplementation(async ({ data }: any) => { const row = { id: `appr-${approvals.length + 1}`, consumedAt: null, decidedAt: null, ...data }; approvals.push(row); return { id: row.id }; });
  m.approvalFindMany.mockImplementation(async (a: any) => {
    const w = a?.where ?? {};
    if (w.actionHash) return approvals.filter((x) => x.actionHash === w.actionHash && x.status === "APPROVED" && x.consumedAt === null && x.runId === w.runId && x.tenantId === w.tenantId);
    if (w.metadata?.path) return approvals.filter((x) => x.runId === w.runId && x.tenantId === w.tenantId && (w.type.in ? w.type.in.includes(x.type) : x.type === w.type) && x.metadata?.[w.metadata.path[0]] === w.metadata.equals);
    return [];
  });
  m.approvalUpdateMany.mockImplementation(async (a: any) => {
    const row = approvals.find((x) => x.id === a.where.id && x.nonce === a.where.nonce && x.status === "APPROVED" && x.consumedAt === null);
    if (!row) return { count: 0 };
    row.consumedAt = a.data.consumedAt;
    return { count: 1 };
  });
  m.toolCallCreate.mockResolvedValue({});
  m.ledgerFindFirst.mockResolvedValue(null);
});
const runnerUnscoped = () => unscoped.filter((u) => !/<- (transitionRun|persistTurnCheckpoint)$/.test(u));
afterEach(() => {
  delete process.env.EXACT_ACTION_APPROVAL;
  expect(runnerUnscoped(), "a run / run-step predicate without the tenant relation (rule #10)").toEqual([]); // every test in this file
});

const attempt = (
  script: (n: number) => object,
  delivery: { jobId?: string; attempt?: number; ownerFinished?: (jobId: string) => Promise<boolean> } = {},
) => {
  let n = 0;
  chat.mockReset().mockImplementation(async () => script(++n));
  return processHierarchicalRun({
    runId: "run-1", tenantId: T, jobId: "synthetic-job", ...delivery,
    pipeline: { id: "p", companyId: "co-1", managerAgentId: "mgr-1", maxDelegationDepth: 3, steps: [] } as never,
    input: "go", origin: { trigger: "manual", ownerUserId: "u1", idempotencyKey: null },
  });
};
const managerRows = () => steps.filter((s) => s.name === "manager:dispatch");
const delegateRows = () => steps.filter((s) => String(s.name).startsWith("delegate:"));
const delegate = () => resp({ stopReason: "tool_calls", toolCalls: [call("d1", "delegate", { agentId: "worker-1", task: "buy ads" })] });

/** Attempt 1: manager delegates; the worker drafts (free tool) and then asks for the gated tool; the run parks. */
async function firstAttempt() {
  await attempt((n) => {
    if (n === 1) return delegate();
    if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("f1", "bra111r_free", {})] });
    if (n === 3) return resp({ stopReason: "tool_calls", toolCalls: [call("s1", "bra111r_spend", { budgetUsd: 50 })] });
    throw new Error("no provider call may follow the approval");
  });
}
const decide = (status: "APPROVED" | "REJECTED") => {
  const a = approvals[0];
  a.status = status; a.decidedAt = new Date(); a.decidedBy = "user-1";
  runStatus = "RUNNING"; // the decide handler re-queues the run
};

describe("approval → resume: the same delegation continues from its checkpoint", () => {
  it("SOH-05: a worker answer enters only its resumed transcript, without re-asking", async () => {
    vi.stubEnv("AGENT_QUESTION_LIMIT", "true");
    try {
      await attempt(n => {
        if (n === 1) return delegate();
        if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("q1", "ask_user", { question: "Region?" })] });
        throw new Error("must park");
      });
      expect(runStatus).toBe("WAITING_APPROVAL");
      const rowId = delegateRows()[0].id;
      expect(approvals[0]).toMatchObject({ type: "INPUT", metadata: { runStepId: rowId, questionAgentId: "worker-1" } });
      decide("APPROVED");
      approvals[0].metadata.note = "Europe only";
      vi.stubEnv("AGENT_QUESTION_LIMIT", "false");
      await attempt(n => n === 1 ? delegate() : resp({ content: n === 2 ? "worker finished" : "done" }));
      expect(chat).toHaveBeenCalledTimes(3);
      expect(JSON.stringify(chat.mock.calls[0][2])).not.toContain("Europe only");
      expect(JSON.stringify(chat.mock.calls[1][2])).toContain("Europe only");
      expect(delegateRows()).toMatchObject([{ id: rowId, status: "COMPLETED" }]);
      expect(approvals).toHaveLength(1);
    } finally { vi.unstubAllEnvs(); }
  });

  it("SOH-05: refuses to resume without a readable decision history", async () => {
    m.approvalFindMany.mockRejectedValueOnce(new Error("offline"));
    await expect(buildResumeGuidance("run-1", T, "step-1")).rejects.toThrow("offline");
  });

  it("attempt 1 parks: one approval, the free tool ran once, nothing else; the run's stored cost covers manager + worker (P4/P4b)", async () => {
    await firstAttempt();
    expect(approvals).toHaveLength(1);
    expect(approvals[0].metadata).toMatchObject({ toolName: "bra111r_spend", runStepId: delegateRows()[0].id });
    expect(freeHandler).toHaveBeenCalledTimes(1);
    expect(spendHandler).not.toHaveBeenCalled();
    expect(chat).toHaveBeenCalledTimes(3);
    expect(runStatus).toBe("WAITING_APPROVAL");
    expect(terminal).toBeNull();
    const [row] = delegateRows();
    expect(row.status).toBe("PENDING");
    expect(row).toMatchObject({ promptTokens: 200_000, completionTokens: 20_000 });
    expect(managerRows()).toMatchObject([{ status: "PENDING", promptTokens: 100_000, completionTokens: 10_000 }]);
    const c = runCost / 3; // manager turn + two worker turns, each costing c
    expect(c).toBeGreaterThan(0);
    expect(Number(row.costUsd)).toBeCloseTo(2 * c, 9); // the worker's two completed turns are on its row
  });

  it("APPROVED: attempt 2 resumes the same row, runs the approved tool once, never re-runs the free tool; cost counted once", async () => {
    await firstAttempt();
    const c = runCost / 3;
    const rowId = delegateRows()[0].id;
    decide("APPROVED");

    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("s2", "bra111r_spend", { budgetUsd: 50 })] }); // worker, as told
      if (n === 3) return resp({ content: "ads bought" }); // worker final
      return resp({ content: "done" }); // manager final
    });

    // no new delegation row: the interrupted one was continued
    expect(delegateRows()).toHaveLength(1);
    expect(delegateRows()[0].id).toBe(rowId);
    expect(delegateRows()[0].status).toBe("COMPLETED");
    // Manager and worker each keep their own transcript and row across both legs.
    const history = chat.mock.calls[0][2];
    expect(history.some((msg: any) => msg.role === "tool" && msg.toolCallId === "d1")).toBe(true);
    expect(history.at(-1).content).toContain("same worker and exact task");
    expect(delegateRows()[0]).toMatchObject({ promptTokens: 400_000, completionTokens: 40_000 });
    expect(managerRows()).toMatchObject([
      { status: "COMPLETED", promptTokens: 300_000, completionTokens: 30_000 },
    ]);
    expect(m.runStep.findMany.mock.calls.at(-1)?.[0].select).toMatchObject({ promptTokens: true, completionTokens: true });
    // side effects: the free tool only ever ran once, the approved tool exactly once, no second approval
    expect(freeHandler).toHaveBeenCalledTimes(1);
    expect(spendHandler).toHaveBeenCalledTimes(1);
    expect(approvals).toHaveLength(1);
    expect(approvals[0].consumedAt).not.toBeNull(); // the single-use grant was spent
    // the worker model saw its own earlier turns AND the decision
    const workerFirstCall = JSON.stringify(chat.mock.calls[1]);
    expect(workerFirstCall).toContain("bra111r_free");
    expect(workerFirstCall).toContain("APPROVED");
    expect(workerFirstCall).toContain("Call it again with exactly the same input");
    // cost: 3 calls in attempt 1 + (manager, worker, worker, manager) in attempt 2 = 7c, every call exactly once
    expect(terminal?.status).toBe("COMPLETED");
    expect(Number(terminal.costUsd)).toBeCloseTo(7 * c, 9);
    expect(Number(delegateRows()[0].costUsd)).toBeCloseTo(4 * c, 9); // 2c before the interruption + 2c after
  });

  it("REJECTED: the worker is told, the gated tool never runs, no second approval, the run completes", async () => {
    await firstAttempt();
    decide("REJECTED");
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ content: "the spend was refused, nothing bought" }); // worker final, as told
      return resp({ content: "done" });
    });
    expect(spendHandler).not.toHaveBeenCalled();
    expect(freeHandler).toHaveBeenCalledTimes(1);
    expect(approvals).toHaveLength(1);
    expect(JSON.stringify(chat.mock.calls[1])).toContain("REJECTED");
    expect(delegateRows()).toHaveLength(1);
    expect(terminal?.status).toBe("COMPLETED");
  });

  it("a run resumed BEFORE the decision never runs the gated tool: the worker is told to wait, the model is not given a grant", async () => {
    await firstAttempt();
    runStatus = "RUNNING"; // someone resumed the run by hand; the approval is still PENDING
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("s2", "bra111r_spend", { budgetUsd: 50 })] }); // tries anyway
      return resp({ content: "stopped" });
    });
    expect(spendHandler).not.toHaveBeenCalled(); // no grant exists: a NEW pending approval is opened instead
    expect(JSON.stringify(chat.mock.calls[1])).toContain("still waiting for a decision");
    expect(approvals.filter((a) => a.status === "APPROVED")).toHaveLength(0);
  });

  it("an interrupted row WITHOUT a readable checkpoint is not resumed: the task starts again in a new row (documented limit)", async () => {
    await firstAttempt();
    delegateRows()[0].transcript = null; // checkpoint lost
    decide("APPROVED");
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ content: "fresh run of the task" });
      return resp({ content: "done" });
    });
    expect(delegateRows()).toHaveLength(2); // old PENDING row stays as the record; a new row ran
    expect(delegateRows()[0].status).toBe("PENDING");
    expect(delegateRows()[1].status).toBe("COMPLETED");
    expect(JSON.stringify(chat.mock.calls[1])).not.toContain("APPROVED");
  });

  it("SOH-06: the saved memory is read when a manager and a worker start, not when they go on", async () => {
    savedNote.mockClear();
    await firstAttempt();
    expect(savedNote.mock.calls.map(([step]) => step.runStepId)).toEqual([managerRows()[0].id, delegateRows()[0].id]);
    decide("APPROVED");
    await attempt((n) => n === 1 ? delegate() : resp({ content: "done" }));
    expect(terminal?.status).toBe("COMPLETED");
    expect(savedNote).toHaveBeenCalledTimes(2);
  });
});

// ── P4 / P4b: every way of being interrupted at a turn boundary keeps what was already paid ──
describe("an interrupted worker's paid cost is kept (pause, cancel, open handoff)", () => {
  /** Attempt 1 where the worker's free tool is what triggers the interruption (one completed worker turn = c). */
  async function interruptedAttempt(how: "PAUSED" | "CANCELLED" | "HANDOFF") {
    freeHandler.mockImplementationOnce(async () => {
      if (how === "HANDOFF") m.ledgerFindFirst.mockResolvedValue({ id: "ho-1", checkpoint: null });
      else runStatus = how;
      return { drafted: true };
    });
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("f1", "bra111r_free", {})] });
      throw new Error("no provider call may follow the interruption");
    });
  }

  for (const how of ["PAUSED", "CANCELLED", "HANDOFF"] as const) {
    it(`${how}: the worker row is PENDING with its paid cost, the run keeps manager + worker, the run is not finalized`, async () => {
      await interruptedAttempt(how);
      expect(chat).toHaveBeenCalledTimes(2); // manager turn, one worker turn
      const [row] = delegateRows();
      expect(row.status).toBe("PENDING");
      expect(row).toMatchObject({ promptTokens: 100_000, completionTokens: 10_000 });
      expect(managerRows()[0]).toMatchObject({ promptTokens: 100_000, completionTokens: 10_000 });
      const c = Number(row.costUsd); // one completed worker turn
      expect(c).toBeGreaterThan(0);
      expect(runCost).toBeCloseTo(2 * c, 9); // + the manager's one completed turn (P4b)
      expect(terminal).toBeNull();
      expect(freeHandler).toHaveBeenCalledTimes(1);
    });
  }

  it("PAUSED then resumed: the finished run's cost is every provider call of both attempts, counted once", async () => {
    await interruptedAttempt("PAUSED");
    const c = runCost / 2;
    runStatus = "RUNNING"; // /resume
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ content: "drafted and finished" }); // worker continues from its checkpoint
      return resp({ content: "done" });
    });
    expect(delegateRows()).toHaveLength(1);
    expect(delegateRows()[0].status).toBe("COMPLETED");
    expect(freeHandler).toHaveBeenCalledTimes(1); // not repeated
    // provider calls: attempt 1 (manager, worker) + attempt 2 (manager, worker, manager final) = 5
    expect(Number(terminal.costUsd)).toBeCloseTo(5 * c, 9);
  });

  it("the stored run cost only ever rises, and only through the tenant's pipeline/company (rule #10)", async () => {
    await interruptedAttempt("PAUSED");
    const written = m.run.updateMany.mock.calls.map((x: any) => x[0]).filter((a: any) => a?.data?.costUsd !== undefined);
    expect(written.length).toBeGreaterThan(0);
    for (const a of written) {
      expect(a.where.OR).toEqual([{ costUsd: null }, { costUsd: { lt: a.data.costUsd } }]);
      expect(a.where.pipeline).toEqual({ company: { tenantId: T } });
    }
  });
});

describe("review findings pinned", () => {
  it("several calls in ONE worker turn run one at a time: after the gated call the rest are deferred (free tool never runs)", async () => {
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("s1", "bra111r_spend", { budgetUsd: 50 }), call("f1", "bra111r_free", {}), call("f2", "bra111r_free", {})] });
      throw new Error("no provider call may follow the approval");
    });
    expect(approvals).toHaveLength(1);
    expect(spendHandler).not.toHaveBeenCalled();
    expect(freeHandler).not.toHaveBeenCalled(); // queued behind the gated call: deferred, never started
  });

  it("a fast decision cannot release later calls in the opening worker turn", async () => {
    const create = m.approvalCreate.getMockImplementation()!;
    m.approvalCreate.mockImplementation(async (args) => {
      const row = await create(args);
      // Before executeTool returns its first PENDING_APPROVAL, the decision has
      // restored RUNNING and enqueued another delivery to continue the task.
      if (approvals.length === 1) decide("APPROVED");
      return row;
    });
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [
        call("gate", "bra111r_spend", { budgetUsd: 50 }),
        call("free", "bra111r_free", {}),
        call("same", "bra111r_spend", { budgetUsd: 50 }),
        call("changed", "bra111r_spend", { budgetUsd: 51 }),
      ] });
      throw new Error("no provider call may follow the approval");
    });

    expect(freeHandler).not.toHaveBeenCalled();
    expect(spendHandler).not.toHaveBeenCalled();
    expect(approvals).toMatchObject([{ status: "APPROVED", consumedAt: null }]);
    expect(chat).toHaveBeenCalledTimes(2);
    expect(runStatus).toBe("RUNNING");
    expect(terminal).toBeNull();
    const [worker] = delegateRows();
    expect(worker.status).toBe("PENDING");
    const results = worker.transcript.messages.filter((msg: { role: string }) => msg.role === "tool");
    expect(results.map((msg: { toolCallId: string }) => msg.toolCallId)).toEqual(["gate", "free", "same", "changed"]);
    expect(JSON.parse(results[0].content).error).toMatch(/^Action paused/);
    for (const msg of results.slice(1)) expect(JSON.parse(msg.content).error).toMatch(/^Deferred:/);
  });

  it("the SAME delegation interrupted twice keeps one row whose cost is the running sum; the finished run counts every call once", async () => {
    // attempt 1: pause after one worker turn
    freeHandler.mockImplementationOnce(async () => { runStatus = "PAUSED"; return { drafted: true }; });
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("f1", "bra111r_free", {})] });
      throw new Error("stop");
    });
    const c = runCost / 2;
    // attempt 2: resumed, one more worker turn, paused again
    runStatus = "RUNNING";
    freeHandler.mockImplementationOnce(async () => { runStatus = "PAUSED"; return { drafted: true }; });
    await attempt((n) => {
      if (n === 1) return delegate();
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("f2", "bra111r_free", {})] });
      throw new Error("stop");
    });
    expect(delegateRows()).toHaveLength(1);
    expect(Number(delegateRows()[0].costUsd)).toBeCloseTo(2 * c, 9); // 1 turn before + 1 turn now, NOT just the latest 1
    expect(delegateRows()[0]).toMatchObject({ promptTokens: 200_000, completionTokens: 20_000 });
    // attempt 3: resumed and finished
    runStatus = "RUNNING";
    await attempt((n) => (n === 1 ? delegate() : n === 2 ? resp({ content: "finished" }) : resp({ content: "done" })));
    expect(delegateRows()[0].status).toBe("COMPLETED");
    expect(delegateRows()[0]).toMatchObject({ promptTokens: 300_000, completionTokens: 30_000 });
    expect(managerRows()).toMatchObject([{ status: "COMPLETED", promptTokens: 400_000, completionTokens: 40_000 }]);
    // calls: (m,w) + (m,w) + (m,w,m) = 7
    expect(Number(terminal.costUsd)).toBeCloseTo(7 * c, 9);
    expect(Number(delegateRows()[0].costUsd)).toBeCloseTo(3 * c, 9);
  });

  it("a size-truncated checkpoint is resumed but the model is told its earliest turns are gone", async () => {
    await firstAttempt();
    delegateRows()[0].transcript = { ...delegateRows()[0].transcript, truncated: true };
    decide("APPROVED");
    await attempt((n) => (n === 1 ? delegate() : n === 2 ? resp({ content: "ok" }) : resp({ content: "done" })));
    expect(JSON.stringify(chat.mock.calls[1])).toContain("earliest part of this conversation was trimmed");
    expect(delegateRows()).toHaveLength(1);
  });
});

describe("tenant scope (rule #10, Codex P1): every run and run-step predicate carries the owning tenant", () => {
  it("park → decide → resume: no run / run-step read or write was issued without the tenant relation", async () => {
    await firstAttempt();
    decide("APPROVED");
    await attempt((n) => (n === 1 ? delegate() : n === 2 ? resp({ stopReason: "tool_calls", toolCalls: [call("s2", "bra111r_spend", { budgetUsd: 50 })] }) : n === 3 ? resp({ content: "ads bought" }) : resp({ content: "done" })));
    expect(terminal?.status).toBe("COMPLETED");
    expect(m.runStep.update.mock.calls.length).toBeGreaterThan(3); // the writes were really exercised
    // Two callers outside the runner are exempt by design and tracked separately: transitionRun (the lifecycle writer
    // verifies the tenant with its own scoped read, then does a scalar-only CAS) and persistTurnCheckpoint (the shared
    // governed loop writes the transcript on a row id the runner created). Everything the runner itself issues is scoped.
    expect(runnerUnscoped()).toEqual([]);
  });

  it("another tenant's run is neither readable nor updatable: a foreign predicate matches nothing", async () => {
    await firstAttempt();
    const foreign = { run: { pipeline: { company: { tenantId: "tenant-B" } } } };
    const rowId = delegateRows()[0].id;
    expect(await m.run.findFirst({ where: { id: "run-1", pipeline: { company: { tenantId: "tenant-B" } } }, select: { status: true } })).toBeNull();
    await expect(m.runStep.update({ where: { id: rowId, ...foreign }, data: { status: "FAILED" } })).rejects.toThrow("P2025");
    expect(delegateRows()[0].status).toBe("PENDING"); // untouched
  });
});

describe("BRA-210 — a RESUMED delegation that then crashes keeps prior + newly paid cost", () => {
  it("attempt 1 parks (2c on the row); attempt 2 resumes, pays one worker turn, then the provider 503s: row FAILED at 3c, run counts every call once", async () => {
    await firstAttempt();
    const c = runCost / 3;
    const rowId = delegateRows()[0].id;
    decide("APPROVED");
    await attempt((n) => {
      if (n === 1) return delegate(); // manager (c)
      if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("f2", "bra111r_free", {})] }); // worker turn, paid (c)
      if (n === 3) throw new Error("GROQ API error 503: upstream unavailable"); // worker dies: NOT paid
      return resp({ content: "gave up" }); // manager final (c)
    });
    expect(delegateRows()).toHaveLength(1);
    expect(delegateRows()[0].id).toBe(rowId);
    expect(delegateRows()[0].status).toBe("FAILED");
    expect(Number(delegateRows()[0].costUsd)).toBeCloseTo(3 * c, 9); // 2c before + 1c paid in the crashed attempt
    expect(delegateRows()[0]).toMatchObject({ promptTokens: 300_000, completionTokens: 30_000 });
    // run total: attempt 1 (3c) + attempt 2 (manager c + worker c + manager c); the crashed call cost nothing
    expect(terminal?.status).toBe("COMPLETED");
    expect(Number(terminal.costUsd)).toBeCloseTo(6 * c, 9);
  });
});

describe("BRA-209: use only measured tokens across interrupted attempts", () => {
  it("does not turn missing usage into measured zero or overwrite it on a later turn", async () => {
    await attempt((n) => {
      if (n === 1) return { ...delegate(), inputTokens: 0, outputTokens: 0, usageIncomplete: true };
      if (n === 2) return resp({ content: "done", inputTokens: 0, outputTokens: 0 });
      return resp({ content: "done" });
    });
    expect(managerRows()[0]).toMatchObject({ status: "COMPLETED", promptTokens: null, completionTokens: null });
    expect(delegateRows()[0]).toMatchObject({ status: "COMPLETED", promptTokens: 0, completionTokens: 0 });
  });

  it("records only the manager's own usage when its next call fails", async () => {
    await attempt((n) => {
      if (n === 1) return { ...delegate(), inputTokens: 41, outputTokens: 3 };
      if (n === 2) return resp({ content: "done", inputTokens: 13, outputTokens: 8 });
      throw new Error("GROQ API error 503: upstream unavailable");
    });
    expect(managerRows()[0]).toMatchObject({ status: "FAILED", promptTokens: 41, completionTokens: 3 });
    expect(delegateRows()[0]).toMatchObject({ status: "COMPLETED", promptTokens: 13, completionTokens: 8 });
  });

  it.each([
    { promptTokens: null, completionTokens: null },
    { promptTokens: 87, completionTokens: null },
    { promptTokens: -1, completionTokens: 1 },
    { promptTokens: 100, completionTokens: 2_147_483_647 },
  ])("keeps an unknown or out-of-range pair out of the real usage totals (%o)", async (prior) => {
    await firstAttempt();
    Object.assign(delegateRows()[0], prior);
    decide("REJECTED");
    await attempt((n) => (n === 1 ? delegate() : resp({ content: "done" })));
    expect(delegateRows()[0]).toMatchObject({ status: "COMPLETED", promptTokens: null, completionTokens: null });
  });
});

describe("BRA-209 manager checkpoint at approval", () => {
  const gate = () => resp({
    stopReason: "tool_calls", toolCalls: [call("m1", "bra111r_spend", { budgetUsd: 50 })],
    inputTokens: 5_000_000, // more than the loop budget, no following turn boundary
  });

  it("keeps a parallel worker's final answer when its sibling has already parked for approval", async () => {
    const draft = call("d2", "delegate", { agentId: "worker-2", task: "draft" });
    let answerStarted!: () => void;
    const inFlight = new Promise<void>((resolve) => { answerStarted = resolve; });
    let releaseAnswer!: () => void;
    const parked = new Promise<void>((resolve) => { releaseAnswer = resolve; });
    const update = m.runStep.update.getMockImplementation()!;
    m.runStep.update.mockImplementation(async (args) => {
      const result = await update(args);
      if (args.data.status === "PENDING" && args.where.id === approvals[0]?.metadata.runStepId) releaseAnswer();
      return result;
    });

    await attempt(async (n) => {
      if (n === 1) return resp({ stopReason: "tool_calls", toolCalls: [
        call("d1", "delegate", { agentId: "worker-1", task: "buy ads" }), draft,
      ] });
      const history = chat.mock.calls[n - 1][2];
      if (history[0].content === "buy ads") {
        await inFlight;
        return resp({ stopReason: "tool_calls", toolCalls: [call("s1", "bra111r_spend", { budgetUsd: 50 })] });
      }
      if (history.length === 1) return resp({ stopReason: "tool_calls", toolCalls: [call("f1", "bra111r_free", {})] });
      answerStarted();
      await parked;
      return resp({ content: "draft ready" });
    });

    expect(runStatus).toBe("WAITING_APPROVAL");
    expect(managerRows()[0].status).toBe("PENDING");
    expect(delegateRows().find((row) => row.agentId === "worker-1")?.status).toBe("PENDING");
    expect(delegateRows().find((row) => row.agentId === "worker-2")).toMatchObject({
      status: "COMPLETED", output: { text: "draft ready" }, promptTokens: 200_000, completionTokens: 20_000,
    });
    expect(spendHandler).not.toHaveBeenCalled();

    // On resumption the same completed task reuses the answer without replaying the free tool.
    decide("REJECTED");
    await attempt((n) => n === 1 ? resp({ stopReason: "tool_calls", toolCalls: [draft] }) : resp({ content: "done" }));
    expect(delegateRows()).toHaveLength(2);
    expect(freeHandler).toHaveBeenCalledOnce();
    expect(chat).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[1][2].at(-1).content).toContain("draft ready");
  });

  it("parks on a direct last-turn gate even when the live checkpoint write failed", async () => {
    m.runStep.updateMany.mockRejectedValueOnce(new Error("synthetic checkpoint write outage"));
    await attempt(gate);
    expect(chat).toHaveBeenCalledOnce();
    expect(approvals).toHaveLength(1);
    expect(runStatus).toBe("WAITING_APPROVAL");
    expect(terminal).toBeNull();
    const [row] = managerRows();
    expect(row).toMatchObject({ status: "PENDING", promptTokens: 5_000_000, completionTokens: 10_000 });
    expect(row.transcript.messages.at(-1)).toMatchObject({ role: "tool", toolCallId: "m1" });
    expect(runCost).toBeGreaterThan(1);
    expect(spendHandler).not.toHaveBeenCalled();
  });

  it("leaves a fast decision to the queued job instead of starting another manager turn", async () => {
    m.runStep.updateMany.mockImplementationOnce(async () => {
      decide("APPROVED");
      return { count: 1 };
    });
    await attempt((n) => n === 1 ? { ...gate(), inputTokens: 100 } : resp({ content: "unexpected" }));
    expect(chat).toHaveBeenCalledOnce();
    expect(runStatus).toBe("RUNNING");
    expect(terminal).toBeNull();
    expect(managerRows()[0]).toMatchObject({ status: "PENDING", promptTokens: 100 });
  });

  it("a second delivery that lost the PENDING claim never starts fresh", async () => {
    await firstAttempt();
    decide("APPROVED");
    m.runStep.updateMany.mockResolvedValueOnce({ count: 0 });
    await attempt(() => resp({ content: "unexpected" }));
    expect(chat).not.toHaveBeenCalled();
    expect(managerRows()).toHaveLength(1);
    expect(terminal).toBeNull();
  });

  it("a local manager paused before its first dispatch starts exactly once on resume", async () => {
    const previous = env.LLM_PROVIDER;
    const read = m.run.findFirst.getMockImplementation()!;
    m.run.findFirst.mockImplementation(async (args) => {
      if (args.select?.handoffs && !localChat.mock.calls.length && runStatus === "RUNNING") runStatus = "PAUSED";
      return read(args);
    });
    try {
      env.LLM_PROVIDER = "local";
      localChat.mockResolvedValue({ turns: [], finalContent: "local answer", totalCostUsd: 0, totalInputTokens: 1, totalOutputTokens: 1 });
      await attempt(() => resp({ content: "unexpected" }));
      expect(localChat).not.toHaveBeenCalled();
      expect(managerRows()).toMatchObject([{ status: "PENDING", transcript: { beforeLocalStart: true } }]);
      m.run.findFirst.mockImplementation(read);
      runStatus = "RUNNING";
      await attempt(() => resp({ content: "unexpected" }), { jobId: "resume-local" });
      expect(localChat).toHaveBeenCalledOnce();
      expect(chat).not.toHaveBeenCalled();
      expect(managerRows()).toMatchObject([{ status: "COMPLETED" }]);
      expect(terminal).toMatchObject({ output: { text: "local answer" } });
    } finally {
      env.LLM_PROVIDER = previous;
    }
  });

  it("a delivery stalled at the heartbeat cannot reopen or fail the replacement's completed worker", async () => {
    await firstAttempt();
    decide("APPROVED");
    const [worker] = delegateRows();
    m.runStep.update.mockClear();
    // Both deliveries load the same PENDING worker. The redelivery wins the
    // manager claim and finishes that worker before the old heartbeat returns.
    const beat = vi.spyOn(heartbeat, "beatRun").mockImplementationOnce(async () => {
      await attempt((n) => {
        if (n === 1) return delegate();
        if (n === 2) return resp({ stopReason: "tool_calls", toolCalls: [call("s2", "bra111r_spend", { budgetUsd: 50 })] });
        return resp({ content: n === 3 ? "winner's worker" : "winner's answer" });
      }, { attempt: 2 });
      return true;
    });
    try {
      await attempt(() => delegate());
    } finally {
      beat.mockRestore();
    }
    expect(terminal).toMatchObject({ status: "COMPLETED", output: { text: "winner's answer" } });
    expect(delegateRows()).toMatchObject([{
      id: worker.id, status: "COMPLETED", output: { text: "winner's worker" }, error: null,
      promptTokens: 400_000, completionTokens: 40_000,
    }]);
    const writes = m.runStep.update.mock.calls.map(([a]) => a).filter((a) => a.where.id === worker.id);
    // The mock does not enforce relation filters. Pin both comparison keys
    // for a takeover in the gap between the manager check and the worker write.
    const [manager] = managerRows();
    const run = { steps: { some: { id: manager.id, status: "RUNNING", startedAt: manager.startedAt } } };
    expect(writes).toMatchObject([
      { where: { status: "PENDING", run }, data: { status: "RUNNING" } },
      { where: { status: "RUNNING", startedAt: worker.startedAt, run }, data: { status: "COMPLETED" } },
    ]);
    expect(spendHandler).toHaveBeenCalledOnce();
    expect(freeHandler).toHaveBeenCalledOnce();
  });

  it("a manager resumes its own approval from the complete turn and records the grant once", async () => {
    await attempt(gate);
    const [first] = managerRows();
    decide("APPROVED");
    await attempt((n) => n === 1 ? { ...gate(), inputTokens: 100 } : resp({ content: "done" }));
    expect(chat.mock.calls[0][2].at(-1).content).toContain("APPROVED");
    expect(managerRows()).toMatchObject([{ id: first.id, status: "COMPLETED", promptTokens: 5_100_100 }]);
    expect(spendHandler).toHaveBeenCalledOnce();
    expect(approvals).toHaveLength(1);
  });

  it("an invalid manager checkpoint cannot silently restart the request", async () => {
    await firstAttempt();
    managerRows()[0].transcript = { messages: [{ role: "tool", content: "orphan" }] };
    decide("APPROVED");
    await attempt(() => resp({ content: "unexpected" }));
    expect(chat).not.toHaveBeenCalled();
    expect(managerRows()).toHaveLength(1);
    expect(terminal?.status).toBe("FAILED");
  });

  it("a pause during the final response can resume and finalize without a second paid answer", async () => {
    await attempt(() => {
      runStatus = "PAUSED";
      return resp({ content: "the final answer" });
    });
    expect(terminal).toBeNull();
    expect(runCost).toBeGreaterThan(0);
    const paid = runCost;
    runStatus = "RUNNING";
    await attempt(() => resp({ content: "billed again" }));
    expect(chat).not.toHaveBeenCalled();
    expect(terminal).toMatchObject({ status: "COMPLETED", output: { text: "the final answer" } });
    expect(Number(terminal.costUsd)).toBeCloseTo(paid, 9);
  });

  it("a separate decision job recovers a failed park after the original owner finishes", async () => {
    const update = m.run.updateMany.getMockImplementation()!;
    // Fail the first write of the park transaction. The turn checkpoint already
    // exists, but neither the run cost nor the final PENDING write has landed.
    m.run.updateMany.mockImplementation(async (args) => {
      if (args.data.costUsd !== undefined) throw new Error("synthetic park failure");
      return update(args);
    });
    const ask = () => ({ ...gate(), inputTokens: 100_000 });
    await expect(attempt(ask)).rejects.toThrow("synthetic park failure");
    m.run.updateMany.mockImplementation(update);
    const [row] = managerRows();
    const originalKey = row.startedAt;
    expect(row.status).toBe("RUNNING");
    expect(runStatus).toBe("WAITING_APPROVAL");
    expect(runCost).toBe(0);
    expect(chat).toHaveBeenCalledOnce();
    const paid = row.transcript.managerUsage.costUsd;
    expect(paid).toBeGreaterThan(0);
    decide("APPROVED");

    const ownerFinished = vi.fn(async (_jobId: string) => true);
    const maxMs = PARK_WAIT.maxMs;
    try {
      PARK_WAIT.maxMs = 0;
      await attempt((n) => n === 1 ? ask() : resp({ content: "done" }), { jobId: "decision-job", ownerFinished });
    } finally {
      PARK_WAIT.maxMs = maxMs;
    }
    expect(ownerFinished).toHaveBeenCalledWith("synthetic-job");
    expect(chat).toHaveBeenCalledTimes(2);
    expect(chat.mock.calls[0][2].at(-1).content).toContain("APPROVED");
    expect(spendHandler).toHaveBeenCalledOnce();
    expect(approvals).toHaveLength(1);
    expect(approvals[0].consumedAt).not.toBeNull();
    expect(managerRows()).toMatchObject([{ id: row.id, status: "COMPLETED", promptTokens: 300_000, completionTokens: 30_000 }]);
    expect(managerRows()[0].startedAt.getTime()).toBeGreaterThan(originalKey.getTime());
    expect(terminal).toMatchObject({ status: "COMPLETED", output: { text: "done" } });
    expect(Number(terminal.costUsd)).toBeCloseTo(3 * paid, 9);
  });

  it.each([
    { label: "text", inputTokens: 100_000, toolCalls: undefined },
    { label: "tool turn at budget stop", inputTokens: 5_000_000, toolCalls: [call("d1", "delegate", {})] },
  ])("takeover re-reads the late $label after a failed close without buying another turn", async ({ inputTokens, toolCalls }) => {
    const update = m.run.updateMany.getMockImplementation()!;
    m.run.updateMany.mockImplementation(async (args) => {
      if (args.data.status === "COMPLETED") throw new Error("synthetic close failure");
      return update(args);
    });
    await expect(attempt(() => resp({ content: "paid answer", inputTokens, toolCalls, stopReason: toolCalls ? "tool_calls" : "stop" }))).rejects.toThrow("synthetic close failure");
    m.run.updateMany.mockImplementation(update);
    expect(chat).toHaveBeenCalledOnce();
    expect(terminal).toBeNull();
    expect(runStatus).toBe("RUNNING");
    const [row] = managerRows();
    expect(row).toMatchObject({ status: "RUNNING", transcript: {
      managerResult: { kind: "answer", text: "paid answer" },
      managerUsage: { costUsd: expect.any(Number), promptTokens: inputTokens, completionTokens: 10_000 },
    } });
    const paid = row.transcript.managerUsage.costUsd;
    expect(paid).toBeGreaterThan(0);

    // The first SELECT started before the old owner's checkpoint committed.
    // The replacement key's read must observe the committed answer and usage.
    const read = m.runStep.findFirst.getMockImplementation()!;
    m.runStep.findFirst.mockImplementationOnce(async (args) => ({ ...await read(args), transcript: null }));
    await attempt(() => resp({ content: "billed again" }), { attempt: 2 });
    expect(chat).not.toHaveBeenCalled();
    expect(managerRows()).toMatchObject([{ id: row.id, status: "COMPLETED", promptTokens: inputTokens, completionTokens: 10_000 }]);
    expect(terminal).toMatchObject({ status: "COMPLETED", output: { text: "paid answer" } });
    expect(Number(terminal.costUsd)).toBeCloseTo(paid, 9);
  });

  it("a failed manager park cannot acknowledge the job while a RUNNING row is stranded", async () => {
    m.runStep.update.mockRejectedValueOnce(new Error("synthetic park outage"));
    const outcome = await attempt(gate).then(() => "returned", () => "retry");
    if (outcome === "returned") {
      expect(managerRows()[0]).toMatchObject({ status: "PENDING" });
      expect(runCost).toBeGreaterThan(0);
    }
    expect(terminal).toBeNull();
  });

  it("a failed cost floor write cannot publish a manager checkpoint with missing spend", async () => {
    const update = m.run.updateMany.getMockImplementation()!;
    m.run.updateMany.mockImplementation(async (args: any) => {
      if (args.data.costUsd !== undefined) throw new Error("synthetic cost outage");
      return update(args);
    });
    await attempt(gate).catch(() => undefined);
    expect(managerRows()[0]?.status).not.toBe("PENDING");
    expect(terminal).toBeNull();
  });

  it("never asks the model to spend a consumed grant again", async () => {
    await attempt(gate);
    decide("APPROVED");
    approvals[0].consumedAt = new Date();
    const note = await buildResumeGuidance("run-1", T, managerRows()[0].id);
    expect(note).toContain("already used");
    expect(note).not.toContain("Call it again");
  });
});
