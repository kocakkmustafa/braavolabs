/**
 * BRA-227 PR-3 — the loop side of the paid-call budget share: spendBudget on the governance context becomes `spend` on the
 * executeTool context, and a charge lands in the BRA-210 ledger (error carry, total cost, budget stop) at once. Without
 * spendBudget (flag off: the executor sets it only with EXACT_ACTION_APPROVAL on) nothing is built.
 * Same mocks as loop-cost-on-failure.test.ts; executeTool is the mock and charges the way the real one does.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

// ── Module mocks (declared before importing the SUT) ──

const envMock = vi.hoisted(() => ({
  LLM_PROVIDER: "api" as string | undefined,
  ANTHROPIC_API_KEY: "sk-ant-system-key" as string | undefined,
  CLAUDE_MODEL: "claude-sonnet-4-5-20250929",
  OFFLINE_MODE: false,
  NATIVE_TOOLUSE_PROVIDERS: undefined as string | undefined,
}));
vi.mock("../../../config/env", () => ({ env: envMock }));

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const db = vi.hoisted(() => ({
  aiConfigFindFirst: vi.fn(),
  aiConfigFindMany: vi.fn(),
  tenantFindUnique: vi.fn(),
  activityLogCreate: vi.fn(),
  steeringFindMany: vi.fn(),
  steeringUpdateMany: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: {
    userAIConfig: {
      findFirst: (...a: unknown[]) => db.aiConfigFindFirst(...a),
      findMany: (...a: unknown[]) => db.aiConfigFindMany(...a),
    },
    tenant: { findUnique: (...a: unknown[]) => db.tenantFindUnique(...a) },
    activityLog: { create: (...a: unknown[]) => db.activityLogCreate(...a) },
    steeringMessage: {
      findMany: (...a: unknown[]) => db.steeringFindMany(...a),
      updateMany: (...a: unknown[]) => db.steeringUpdateMany(...a),
    },
  },
}));

const publishRunEventMock = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/runEvents", () => ({
  publishRunEvent: (...a: unknown[]) => publishRunEventMock(...a),
}));

const decryptMock = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/encryption", () => ({
  decryptForTenant: (...a: unknown[]) => decryptMock(...a),
  encryptForTenant: vi.fn(() => "encrypted"),
}));

vi.mock("../../../lib/ssrf", () => ({
  assertSafeExternalUrl: async () => {},
  SsrfError: class SsrfError extends Error {},
}));

vi.mock("../registry", () => ({
  getTool: (name: string) =>
    name === "get_time"
      ? {
          name: "get_time",
          description: "Return the current time for a timezone",
          inputSchema: {
            type: "object",
            properties: { timezone: { type: "string" } },
            required: ["timezone"],
          },
          handler: async () => ({ time: "now" }),
        }
      : undefined,
}));

const executeToolMock = vi.hoisted(() => vi.fn());
vi.mock("../tool-executor", () => ({
  executeTool: (...a: unknown[]) => executeToolMock(...a),
}));

vi.mock("../claude-local", () => ({ runLocalAgentLoop: vi.fn() }));

const tryConsumeTrialRunMock = vi.hoisted(() => vi.fn());
const commitTrialRunMock = vi.hoisted(() => vi.fn());
const refundTrialReservationMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/trial-llm", () => ({
  tryConsumeTrialRun: (...a: unknown[]) => tryConsumeTrialRunMock(...a),
  commitTrialRun: (...a: unknown[]) => commitTrialRunMock(...a),
  refundTrialReservation: (...a: unknown[]) => refundTrialReservationMock(...a),
}));

// ai-client — ONLY chatCompletion is mocked; getTenantAIConfig, catalogues
// and model resolution stay REAL so the chain resolution under test is the
// production one.
const chatCompletionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/ai-client")>();
  return {
    ...actual,
    chatCompletion: (...a: unknown[]) => chatCompletionMock(...a),
  };
});

import { runAgentLoop, withCostSoFar, HandoffInterrupt, type AgentGovContext } from "../claude";
import { ProviderExhaustedError, isHandoffTriggerEligible } from "../../../services/provider-chain";
import { ProviderHttpError, type AIClientConfig, type ChatCompletionResult } from "../../../services/ai-client";

const TENANT = "tenant-t7";
const SYSTEM_KEY = "sk-ant-system-key";
const TRIAL_KEY = "gsk-trial-holding";

const GOV: AgentGovContext = {
  tenantId: TENANT,
  companyId: "co-1",
  runId: "run-t7",
  runStepId: "rs-1",
};

function completion(partial: Partial<ChatCompletionResult>): ChatCompletionResult {
  return {
    content: "done",
    inputTokens: 10,
    outputTokens: 5,
    model: "llama-3.3-70b-versatile",
    provider: "GROQ",
    stopReason: "stop",
    ...partial,
  };
}

interface RowSpec {
  provider: string;
  model: string;
  apiKey?: string | null; // plaintext the decrypt mock returns; null = keyless row
  baseUrl?: string | null;
  isDefault?: boolean;
  fallbackOrder?: number | null;
  allowSystemFallback?: boolean;
  corruptKey?: boolean; // decryptForTenant throws for this row
}

/** Seed the tenant's UserAIConfig rows for BOTH resolution paths (legacy
 * findFirst default-row semantics and the T7 findMany chain builder). */
function seedTenantRows(rows: RowSpec[], plan: string = "FREE"): void {
  const dbRows = rows.map((r, i) => ({
    id: `cfg-${i}`,
    tenantId: TENANT,
    provider: r.provider,
    model: r.model,
    encryptedApiKey: r.apiKey == null ? null : `enc:${r.apiKey}`,
    baseUrl: r.baseUrl ?? null,
    isDefault: r.isDefault ?? false,
    fallbackOrder: r.fallbackOrder ?? null,
    allowSystemFallback: r.allowSystemFallback ?? false,
    createdAt: new Date(2026, 0, 1 + i),
  }));
  const sorted = [...dbRows].sort((a, b) =>
    a.isDefault === b.isDefault
      ? a.createdAt.getTime() - b.createdAt.getTime()
      : a.isDefault
        ? -1
        : 1,
  );
  db.aiConfigFindFirst.mockResolvedValue(sorted[0] ?? null);
  db.aiConfigFindMany.mockResolvedValue(dbRows);
  db.tenantFindUnique.mockResolvedValue({ plan });
  decryptMock.mockImplementation((blob: string) => {
    const spec = rows.find((r) => r.apiKey != null && `enc:${r.apiKey}` === blob);
    if (!spec || spec.corruptKey) throw new Error("decrypt failed");
    return spec.apiKey;
  });
}

beforeEach(async () => {
  vi.clearAllMocks();
  envMock.ANTHROPIC_API_KEY = SYSTEM_KEY;
  envMock.OFFLINE_MODE = false;
  db.steeringFindMany.mockResolvedValue([]);
  db.steeringUpdateMany.mockResolvedValue({ count: 0 });
  db.activityLogCreate.mockResolvedValue({});
  executeToolMock.mockResolvedValue({ status: "SUCCESS", output: { ok: true }, durationMs: 2 });
  tryConsumeTrialRunMock.mockResolvedValue(null);
  commitTrialRunMock.mockResolvedValue(undefined);
  seedTenantRows([]);
  // Circuit-breaker state is module-level — reset between tests once the
  // T7 module exists (guarded import so the RED run predates the file).
  try {
    const chain = await import("../../../services/provider-chain");
    chain.resetProviderCircuits();
  } catch {
    /* pre-T7 red run — module not written yet */
  }
});



const hit5xx = () => new Error("DEEPSEEK API error 503: upstream unavailable");
const toolTurn = (id: string) =>
  completion({
    content: "working",
    provider: "DEEPSEEK",
    model: "deepseek-chat",
    inputTokens: 100_000,
    outputTokens: 10_000,
    toolCalls: [{ id, name: "get_time", argumentsJson: '{"timezone":"UTC"}' }],
    stopReason: "tool_calls",
  });
const finalTurn = () =>
  completion({ content: "done", provider: "DEEPSEEK", model: "deepseek-chat", inputTokens: 100_000, outputTokens: 10_000 });
const run = () =>
  runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"], tenantId: TENANT, govContext: GOV });
const costOf = (e: unknown) => (e as { costSoFarUsd?: number }).costSoFarUsd;

type Spend = { commit(u: number): void; charge(u: number): { ok: boolean }; remainingUsd(): number };
const PAID = 0.25;
const GOV_SPEND: AgentGovContext = { ...GOV, spendBudget: { limitMicros: 1_000_000, seedMicros: 100_000 } };
const runSpend = (gov: AgentGovContext = GOV_SPEND, budgetUsd?: number) =>
  runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"], tenantId: TENANT, govContext: gov, ...(budgetUsd !== undefined ? { budgetUsd } : {}) });
const chargingTool = (amount: number, after?: () => never) =>
  async (_n: string, _i: unknown, ctx: { spend: Spend }) => {
    // As in tool-executor, a reservation already committed must remain on the ledger.
    if (!ctx.spend.charge(amount).ok) ctx.spend.commit(amount);
    if (after) after();
    return { status: "COMPLETED", output: { ok: true }, durationMs: 1 };
  };

describe("BRA-227 PR-3 — loop ledger and the budget share", () => {
  beforeEach(() => {
    seedTenantRows([{ provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true }]);
    executeToolMock.mockReset();
    chatCompletionMock.mockReset();
  });

  it("flag off (no spendBudget): the executor context carries no spend", async () => {
    executeToolMock.mockResolvedValue({ status: "COMPLETED", output: { ok: true }, durationMs: 1 });
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    await runSpend(GOV);
    expect(executeToolMock.mock.calls[0][2]).not.toHaveProperty("spend");
  });

  it("spendBudget → spend on the context; remaining = limit − seed − loop LLM cost", async () => {
    let seen = -1;
    executeToolMock.mockImplementationOnce(async (_n: string, _i: unknown, ctx: { spend: Spend }) => {
      seen = ctx.spend.remainingUsd();
      return { status: "COMPLETED", output: { ok: true }, durationMs: 1 };
    });
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    const r = await runSpend();
    expect(seen).toBeCloseTo(1 - 0.1 - r.turns[0].costUsd, 6);
  });

  it("a charge is in the ledger at once: the loop's total cost includes it", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const base = (await runSpend(GOV)).totalCostUsd; // one LLM turn, no tools
    executeToolMock.mockImplementation(chargingTool(PAID));
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    const withPaid = await runSpend();
    expect(withPaid.totalCostUsd).toBeCloseTo(2 * base + PAID, 9);
  });

  it("the handler throws after the charge and the loop dies: the paid amount is not lost (BRA-210 carry)", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const oneTurn = (await runSpend(GOV)).totalCostUsd;
    executeToolMock.mockImplementation(chargingTool(PAID, () => { throw new Error("handler exploded after the charge"); }));
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockRejectedValue(hit5xx());
    const err = await runSpend().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(costOf(err)).toBeCloseTo(oneTurn + PAID, 9);
  });

  it("BRA-358: a new tool cannot spend more than the loop share even when the run has room", async () => {
    executeToolMock.mockImplementation(async (_n: string, _i: unknown, ctx: { spend: Spend }) => {
      expect(ctx.spend.charge(PAID).ok).toBe(false);
      return { status: "FAILED", output: null, durationMs: 1 };
    });
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    const r = await runSpend(GOV_SPEND, 0.2);
    expect(r.totalCostUsd).toBeLessThan(PAID);
    expect(executeToolMock).toHaveBeenCalledOnce();
  });

  it("the loop budget stop sees the paid amount (a charge past the loop budget ends the loop)", async () => {
    executeToolMock.mockImplementation(chargingTool(PAID));
    chatCompletionMock.mockResolvedValue(toolTurn("c1"));
    const r = await runSpend(GOV_SPEND, 0.2); // the LLM turn alone is below 0.2, the charge pushes it over
    expect(r.turns).toHaveLength(1);
    expect(r.totalCostUsd).toBeGreaterThan(0.2);
  });

  it("five parallel tool calls in one turn: the charges can never add up past the remainder", async () => {
    const five = completion({
      content: "working", provider: "DEEPSEEK", model: "deepseek-chat", inputTokens: 1, outputTokens: 1, stopReason: "tool_calls",
      toolCalls: Array.from({ length: 5 }, (_, i) => ({ id: `c${i}`, name: "get_time", argumentsJson: '{"timezone":"UTC"}' })),
    });
    const oks: boolean[] = [];
    executeToolMock.mockImplementation(async (_n: string, _i: unknown, ctx: { spend: Spend }) => {
      await Promise.resolve();
      oks.push(ctx.spend.charge(0.3).ok);
      return { status: "COMPLETED", output: { ok: true }, durationMs: 1 };
    });
    chatCompletionMock.mockResolvedValueOnce(five).mockResolvedValueOnce(finalTurn());
    const r = await runSpend({ ...GOV, spendBudget: { limitMicros: 1_000_000, seedMicros: 0 } });
    expect(oks.filter(Boolean)).toHaveLength(3);
    expect(r.totalCostUsd).toBeLessThanOrEqual(1);
  });
});
