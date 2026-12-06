/**
 * BRA-210 — a provider loop that DIES mid-run still PAID for the turns it finished. runProviderAgentLoop stamps that
 * spend on the thrown error (`costSoFarUsd`, non-enumerable) so a caller with a cost ledger (the hierarchical runner)
 * can record it. Evidence: spend before a 5xx on turn 1 / 2 / 3, the exhausted-chain marker keeps its identity, the
 * success path is unchanged, withCostSoFar edge cases (HandoffInterrupt, non-Error, frozen, overwrite).
 * Mocked: prisma, encryption, trial-llm, chatCompletion. REAL: the loop, provider-chain, cost pricing.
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

describe("BRA-210 — the spend of finished turns rides on the error of a dying loop", () => {
  beforeEach(() => {
    seedTenantRows([{ provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true }]);
  });

  it("5xx on turn 2: the error carries exactly turn 1's cost (a reference one-turn run prices it)", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const ref = await run();
    const oneTurn = ref.totalCostUsd;
    expect(oneTurn).toBeGreaterThan(0);

    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockRejectedValue(hit5xx());
    const err = await run().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderExhaustedError); // identity of the exhausted-chain marker is kept
    expect(costOf(err)).toBeCloseTo(oneTurn, 12);
    expect(Object.keys(err as object)).not.toContain("costSoFarUsd"); // non-enumerable: not serialized into logs/rows
  });

  it("5xx on turn 3: the error carries the sum of turns 1 and 2", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const oneTurn = (await run()).totalCostUsd;
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(toolTurn("c2")).mockRejectedValue(hit5xx());
    const err = await run().then(() => null, (e: unknown) => e);
    expect(costOf(err)).toBeCloseTo(2 * oneTurn, 12);
  });

  it("5xx on the FIRST turn: nothing was paid, the error carries 0 (never NaN / undefined)", async () => {
    chatCompletionMock.mockRejectedValue(hit5xx());
    const err = await run().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(costOf(err)).toBe(0);
  });

  it("a FATAL (400) error after a paid turn carries the paid cost too (raw error, not the marker)", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const oneTurn = (await run()).totalCostUsd;
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockRejectedValue(new Error("DEEPSEEK API error 400: invalid request body"));
    const err = await run().then(() => null, (e: unknown) => e);
    expect(err).not.toBeInstanceOf(ProviderExhaustedError);
    expect(costOf(err)).toBeCloseTo(oneTurn, 12);
  });

  it("the TOOL layer throws after the provider answered (DB write in executeTool): that turn was paid and is carried", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const oneTurn = (await run()).totalCostUsd;
    chatCompletionMock.mockReset();
    // turn 1 answers with a tool call; the executor itself throws (not a tool error result)
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1"));
    executeToolMock.mockRejectedValueOnce(new Error("prisma: connection lost"));
    const err = await run().then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(costOf(err)).toBeCloseTo(oneTurn, 12); // turn 1 paid, then the tool layer threw
  });

  it("two turns, the tool layer throws in turn 2: both paid turns are carried", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const oneTurn = (await run()).totalCostUsd;
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(toolTurn("c2"));
    executeToolMock
      .mockResolvedValueOnce({ status: "SUCCESS", output: { ok: true }, durationMs: 2 })
      .mockRejectedValueOnce(new Error("prisma: connection lost"));
    const err = await run().then(() => null, (e: unknown) => e);
    expect(costOf(err)).toBeCloseTo(2 * oneTurn, 12);
  });

  it("BRA-291: the id of the tool_calls row executeTool wrote rides on the turn's tool call (the pipeline executor must not write it again); absent when executeTool wrote none", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(toolTurn("c2")).mockResolvedValueOnce(finalTurn());
    executeToolMock
      .mockResolvedValueOnce({ status: "COMPLETED", output: { ok: true }, durationMs: 2, toolCallId: "row-1" })
      .mockResolvedValueOnce({ status: "PENDING_APPROVAL", output: null, durationMs: 1, approvalId: "ap-1" });
    const r = await run();
    expect(r.turns[0].toolCalls[0].toolCallId).toBe("row-1");
    expect(r.turns[1].toolCalls[0]).not.toHaveProperty("toolCallId"); // a paused call has no row yet: the executor records it
  });

  it("the success path is unchanged: totalCostUsd is the sum, nothing is thrown", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    const r = await run();
    expect(r.turns).toHaveLength(2);
    expect(r.totalCostUsd).toBeGreaterThan(0);
  });
});

describe("BRA-210 — withCostSoFar", () => {
  it("always overwrites (an inner loop's figure cannot leak into the outer loop's error)", () => {
    const e = withCostSoFar(new Error("x"), 0.7);
    expect(costOf(e)).toBe(0.7);
    withCostSoFar(e, 0);
    expect(costOf(e)).toBe(0);
  });
  it("garbage cost values become 0", () => {
    for (const bad of [NaN, -1, Infinity * 0]) expect(costOf(withCostSoFar(new Error("x"), bad as number))).toBe(0);
  });
  it("HandoffInterrupt keeps its own constructor field; non-Error throws and frozen errors do not throw", () => {
    const hi = new HandoffInterrupt("run-1", "PAUSED", null, 0.42);
    expect(withCostSoFar(hi, 9)).toBe(hi);
    expect(hi.costSoFarUsd).toBe(0.42);
    expect(withCostSoFar("boom", 1)).toBe("boom");
    const frozen = Object.freeze(new Error("frozen"));
    expect(() => withCostSoFar(frozen, 1)).not.toThrow();
    expect(costOf(frozen)).toBeUndefined();
  });
});
