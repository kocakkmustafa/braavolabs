/**
 * BRA-227 PR-1 — the sequential agent loop STOPS at the turn boundary when a tool call opened an approval
 * (govContext.stopOnApproval, set by the executor only while EXACT_ACTION_APPROVAL is ON).
 *
 * Why: until now the loop turned PENDING_APPROVAL into an error text, the model answered, and the executor wrote the
 * step COMPLETED — the approved call could never run (BRA-226). With the flag ON the loop now persists its checkpoint
 * (tool results included) and throws ApprovalPauseInterrupt; the executor keeps the step PENDING and resumes it.
 * Flag OFF (live) the loop is byte-for-byte the old one: asserted here as the golden case.
 *
 * Mocked: prisma, encryption, trial-llm, chatCompletion, executeTool. REAL: the loop, provider-chain, cost pricing.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const envMock = vi.hoisted(() => ({
  LLM_PROVIDER: "api" as string | undefined,
  ANTHROPIC_API_KEY: "test-placeholder-system-key" as string | undefined,
  CLAUDE_MODEL: "claude-sonnet-4-5-20250929",
  OFFLINE_MODE: false,
  NATIVE_TOOLUSE_PROVIDERS: undefined as string | undefined,
}));
vi.mock("../../../config/env", () => ({ env: envMock }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const db = vi.hoisted(() => ({
  aiConfigFindFirst: vi.fn(),
  aiConfigFindMany: vi.fn(),
  tenantFindUnique: vi.fn(),
  activityLogCreate: vi.fn(),
  steeringFindMany: vi.fn(),
  steeringUpdateMany: vi.fn(),
  runStepUpdate: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findFirst: vi.fn().mockResolvedValue({ status: "RUNNING", handoffs: [] }) },
    userAIConfig: { findFirst: (...a: unknown[]) => db.aiConfigFindFirst(...a), findMany: (...a: unknown[]) => db.aiConfigFindMany(...a) },
    tenant: { findUnique: (...a: unknown[]) => db.tenantFindUnique(...a) },
    activityLog: { create: (...a: unknown[]) => db.activityLogCreate(...a) },
    steeringMessage: { findMany: (...a: unknown[]) => db.steeringFindMany(...a), updateMany: (...a: unknown[]) => db.steeringUpdateMany(...a) },
    runStep: {
      update: (...a: unknown[]) => db.runStepUpdate(...a),
      // the turn checkpoint is a tenant-bound updateMany (BRA-225); recorded on the same spy
      updateMany: async (...a: unknown[]) => { await db.runStepUpdate(...a); return { count: 1 }; },
    },
  },
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
const decryptMock = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/encryption", () => ({ decryptForTenant: (...a: unknown[]) => decryptMock(...a), encryptForTenant: vi.fn(() => "encrypted") }));
vi.mock("../../../lib/ssrf", () => ({ assertSafeExternalUrl: async () => {}, SsrfError: class SsrfError extends Error {} }));
vi.mock("../registry", () => ({
  getTool: (name: string) =>
    name === "paid_x" ? { name: "paid_x", description: "paid tool (test)", inputSchema: { type: "object", properties: {} }, handler: async () => ({ ok: true }) } : undefined,
}));
const executeToolMock = vi.hoisted(() => vi.fn());
vi.mock("../tool-executor", () => ({ executeTool: (...a: unknown[]) => executeToolMock(...a) }));
vi.mock("../claude-local", () => ({ runLocalAgentLoop: vi.fn() }));
vi.mock("../../../services/trial-llm", () => ({
  tryConsumeTrialRun: vi.fn().mockResolvedValue(null),
  commitTrialRun: vi.fn().mockResolvedValue(undefined),
  refundTrialReservation: vi.fn().mockResolvedValue(undefined),
}));
const chatCompletionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/ai-client")>();
  return { ...actual, chatCompletion: (...a: unknown[]) => chatCompletionMock(...a) };
});

import { runAgentLoop, HandoffInterrupt, ApprovalPauseInterrupt, type AgentGovContext } from "../claude";
import type { ChatCompletionResult } from "../../../services/ai-client";

const TENANT = "tenant-pause";
const GOV: AgentGovContext = { tenantId: TENANT, companyId: "co-1", runId: "run-pause", runStepId: "rs-pause" };

const completion = (p: Partial<ChatCompletionResult>): ChatCompletionResult => ({
  content: "done", inputTokens: 100_000, outputTokens: 10_000, model: "deepseek-chat", provider: "DEEPSEEK", stopReason: "stop", ...p,
});
const toolTurn = (id: string, name = "paid_x") =>
  completion({ content: "buying", toolCalls: [{ id, name, argumentsJson: '{"q":"a"}' }], stopReason: "tool_calls" });
const pending = (approvalId: string) => ({ status: "PENDING_APPROVAL", approvalId, output: null, durationMs: 1 });
const run = (gov: AgentGovContext) => runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["paid_x"], tenantId: TENANT, govContext: gov });

beforeEach(() => {
  vi.clearAllMocks();
  chatCompletionMock.mockReset();
  executeToolMock.mockReset();
  db.steeringFindMany.mockResolvedValue([]);
  db.steeringUpdateMany.mockResolvedValue({ count: 0 });
  db.activityLogCreate.mockResolvedValue({});
  db.runStepUpdate.mockResolvedValue({});
  const row = {
    id: "cfg-0", tenantId: TENANT, provider: "DEEPSEEK", model: "deepseek-chat", encryptedApiKey: "enc:test-placeholder-ds-key",
    baseUrl: null, isDefault: true, fallbackOrder: null, allowSystemFallback: false, createdAt: new Date(2026, 0, 1),
  };
  db.aiConfigFindFirst.mockResolvedValue(row);
  db.aiConfigFindMany.mockResolvedValue([row]);
  db.tenantFindUnique.mockResolvedValue({ plan: "FREE" });
  decryptMock.mockReturnValue("test-placeholder-ds-key");
});

describe("stopOnApproval ON: the loop stops at the turn boundary after a tool call opened an approval", () => {
  it("throws ApprovalPauseInterrupt (a HandoffInterrupt) carrying the approval id and the paid cost; no second model call", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValue(completion({ content: "should never be asked" }));
    executeToolMock.mockResolvedValue(pending("ap-1"));
    const err = await run({ ...GOV, stopOnApproval: true }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ApprovalPauseInterrupt);
    expect(err).toBeInstanceOf(HandoffInterrupt); // the executor's interrupt branch already knows how to park a step on it
    expect((err as InstanceType<typeof ApprovalPauseInterrupt>).approvalIds).toEqual(["ap-1"]);
    expect((err as InstanceType<typeof ApprovalPauseInterrupt>).costSoFarUsd).toBeGreaterThan(0);
    expect(chatCompletionMock).toHaveBeenCalledTimes(1);
    expect(executeToolMock).toHaveBeenCalledTimes(1);
  });

  it("the checkpoint is persisted BEFORE the throw, tool results included (the paused call's result is in it)", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1"));
    executeToolMock.mockResolvedValue(pending("ap-1"));
    await run({ ...GOV, stopOnApproval: true }).catch(() => undefined);
    const writes = db.runStepUpdate.mock.calls.map((c) => (c[0] as { where: { id: string }; data: { transcript?: { messages: Array<{ role: string; content?: string; toolCalls?: unknown[] }> } } }));
    const last = writes[writes.length - 1];
    expect(last.where.id).toBe("rs-pause");
    const messages = last.data.transcript!.messages;
    expect(messages.some((m) => m.role === "assistant" && (m.toolCalls ?? []).length === 1)).toBe(true);
    expect(messages.some((m) => m.role === "tool" && String(m.content).includes("Action paused"))).toBe(true);
  });

  it("two parallel calls in one turn: the one that needs no approval finishes, both results are in the checkpoint, ids of ALL paused calls are reported", async () => {
    chatCompletionMock.mockResolvedValueOnce(completion({
      content: "two things", stopReason: "tool_calls",
      toolCalls: [{ id: "c1", name: "paid_x", argumentsJson: '{"q":"a"}' }, { id: "c2", name: "paid_x", argumentsJson: '{"q":"b"}' }, { id: "c3", name: "paid_x", argumentsJson: '{"q":"c"}' }],
    }));
    executeToolMock
      .mockResolvedValueOnce(pending("ap-1"))
      .mockResolvedValueOnce({ status: "COMPLETED", output: { ok: true }, durationMs: 1 })
      .mockResolvedValueOnce(pending("ap-3"));
    const err = await run({ ...GOV, stopOnApproval: true }).then(() => null, (e: unknown) => e);
    expect((err as InstanceType<typeof ApprovalPauseInterrupt>).approvalIds).toEqual(["ap-1", "ap-3"]);
    expect(executeToolMock).toHaveBeenCalledTimes(3);
  });

  it("the interrupt CARRIES the turns of the paused leg (every tool call incl. the paused one) so the executor can record them (#374 Codex P1: tool_calls)", async () => {
    chatCompletionMock.mockResolvedValueOnce(completion({
      content: "two things", stopReason: "tool_calls",
      toolCalls: [{ id: "c1", name: "paid_x", argumentsJson: '{"q":"a"}' }, { id: "c2", name: "paid_x", argumentsJson: '{"q":"b"}' }],
    }));
    executeToolMock
      .mockResolvedValueOnce(pending("ap-1"))
      .mockResolvedValueOnce({ status: "COMPLETED", output: { ok: true }, durationMs: 1 });
    const err = (await run({ ...GOV, stopOnApproval: true }).then(() => null, (e: unknown) => e)) as InstanceType<typeof ApprovalPauseInterrupt>;
    expect(err.turns).toHaveLength(1);
    expect(err.turns[0].toolCalls.map((t) => t.name)).toEqual(["paid_x", "paid_x"]);
    expect(err.turns[0].toolCalls[0].error).toMatch(/Action paused/);
    expect(err.turns[0].toolCalls[1].output).toEqual({ ok: true });
  });

  it("a turn WITHOUT a paused call is unaffected (the loop goes on and finishes)", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(completion({ content: "all done" }));
    executeToolMock.mockResolvedValue({ status: "COMPLETED", output: { ok: true }, durationMs: 1 });
    const r = await run({ ...GOV, stopOnApproval: true });
    expect(r.finalContent).toBe("all done");
    expect(chatCompletionMock).toHaveBeenCalledTimes(2);
  });

  it("a hierarchical loop never throws it (it has its own gate handling)", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(completion({ content: "worker done" }));
    executeToolMock.mockResolvedValue(pending("ap-1"));
    const r = await run({ ...GOV, stopOnApproval: true, hierarchical: "worker" });
    expect(r.finalContent).toBe("worker done");
  });
});

describe("stopOnApproval absent (flag OFF = live): the loop is unchanged", () => {
  it("GOLDEN: the paused call is an error text, the loop asks the model again and returns normally", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(completion({ content: "the purchase is waiting for approval" }));
    executeToolMock.mockResolvedValue(pending("ap-1"));
    const r = await run(GOV);
    expect(r.finalContent).toBe("the purchase is waiting for approval");
    expect(r.turns[0].toolCalls[0].error).toBe("Action paused — waiting for spend approval (approval id ap-1)");
    expect(chatCompletionMock).toHaveBeenCalledTimes(2);
  });

  it("stopOnApproval: false behaves like absent", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(completion({ content: "ok" }));
    executeToolMock.mockResolvedValue(pending("ap-1"));
    const r = await run({ ...GOV, stopOnApproval: false });
    expect(r.finalContent).toBe("ok");
  });
});
