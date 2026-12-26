/**
 * Unified provider agent loop (E2/T4) — mocked chatCompletion, zero network.
 *
 * Covers the plan's required paths:
 *   • 2-turn native tool-use loop on a non-Anthropic provider (governed
 *     executeTool + canonical transcript round-trip),
 *   • steering drain → injection + STEERING_APPLIED event (now on every
 *     provider path, not just Anthropic),
 *   • budget-stop with REAL modelPricing costs (flat $2/$8 estimate gone),
 *   • fail-expensive pricing for unknown non-Anthropic models (§2.6),
 *   • $0 pricing for local providers,
 *   • ToolsUnsupportedError → prompt-embedded single-shot fallback,
 *   • maxTokens threading (hardcoded 4096 removed — A8),
 *   • model hierarchy resolveModelForProvider (§2.4 / F-020),
 *   • trial path routed through the unified loop with the maxTurns clamp.
 */
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { ResumeClaimError } from "../resume-claim";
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

const runRead = vi.hoisted(() => vi.fn());
const checkpointWrite = vi.hoisted(() => vi.fn());
const freezeLedger = vi.hoisted(() => vi.fn());
const legacyFreeze = vi.hoisted(() => vi.fn());
const steeringFindMany = vi.hoisted(() => vi.fn());
const steeringUpdateMany = vi.hoisted(() => vi.fn());
const aiConfigFindMany = vi.hoisted(() => vi.fn());
const tenantFindUnique = vi.hoisted(() => vi.fn());
const activityLogCreate = vi.hoisted(() => vi.fn());
const benchSuiteFindUnique = vi.hoisted(() => vi.fn());
const benchRunCreate = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findFirst: runRead },
    runStep: { updateMany: checkpointWrite, findMany: vi.fn().mockResolvedValue([]), count: vi.fn().mockResolvedValue(1) },
    handoffLedger: { updateMany: freezeLedger, update: legacyFreeze },
    steeringMessage: {
      findMany: (...a: unknown[]) => steeringFindMany(...a),
      updateMany: (...a: unknown[]) => steeringUpdateMany(...a),
    },
    userAIConfig: {
      findUnique: vi.fn(),
      upsert: vi.fn(),
      // The T7 chain builder resolves tenant rows via findMany.
      findMany: (...a: unknown[]) => aiConfigFindMany(...a),
    },
    tenant: { findUnique: (...a: unknown[]) => tenantFindUnique(...a) },
    activityLog: { create: (...a: unknown[]) => activityLogCreate(...a) },
    benchSuite: {findUnique: benchSuiteFindUnique}, benchRun: {create: benchRunCreate, findFirst: vi.fn().mockResolvedValue(null)},
  },
  tenantTx: (fn: (tx: unknown) => unknown) => fn({ runStep: { updateMany: checkpointWrite }, steeringMessage: { updateMany: (...a: unknown[]) => steeringUpdateMany(...a) } }),
}));

const recordReplyMock = vi.hoisted(() => vi.fn());
vi.mock("../../run/chat-reply", () => ({ recordAssistantReply: (...a: unknown[]) => recordReplyMock(...a) }));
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

// Registry — one known test tool; everything else unregistered.
const registryToolHandler = vi.hoisted(() => vi.fn(async () => ({time: "now"})));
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
          handler: registryToolHandler,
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

// ai-client — ONLY chatCompletion mocked; everything else
// (ToolsUnsupportedError, resolveModelForProvider, catalogues) REAL.
const chatCompletionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/ai-client")>();
  return {
    ...actual,
    chatCompletion: (...a: unknown[]) => chatCompletionMock(...a),
  };
});

import { runAgentLoop, runProviderAgentLoop, type AgentGovContext } from "../claude";
import {
  ToolsUnsupportedError,
  resolveModelForProvider,
  toAnthropicMessages,
  type ChatCompletionResult,
  type ChatMessage,
  type AIClientConfig,
} from "../../../services/ai-client";
import { tenantTxDb } from "../../../lib/tenant-tx-db";
import { resetProviderCircuits } from "../../../services/provider-chain";
import { runTenantCascade } from "../../research/cascade.service";
import { compareAcrossModels } from "../../../services/multi-model";
import { runBenchSuite } from "../../bench/bench.service";

describe("exact effort agent propagation", () => {
  beforeEach(() => chatCompletionMock.mockReset());
  const exact: AIClientConfig = {provider: "CEREBRAS", model: "gpt-oss-120b", apiKey: "synthetic-key"};
  it("threads effort on native turns and the same-model tool fallback", async () => {
    chatCompletionMock.mockRejectedValueOnce(new ToolsUnsupportedError("CEREBRAS", "gpt-oss-120b", "synthetic tools rejection"))
      .mockResolvedValueOnce(completion({provider: "CEREBRAS", model: "gpt-oss-120b", content: "answer"}));
    await runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: ["get_time"], maxTurns: 1,
      aiConfigOverride: exact, reasoningEffort: "high"} as any);
    expect(chatCompletionMock).toHaveBeenCalledTimes(2);
    expect(chatCompletionMock.mock.calls[0][4]).toMatchObject({reasoningEffort: "high", tools: expect.any(Array)});
    expect(chatCompletionMock.mock.calls[1][4]).toEqual({reasoningEffort: "high"});
    expect(chatCompletionMock.mock.calls.map(c => c[0].model)).toEqual(["gpt-oss-120b", "gpt-oss-120b"]);
  });
  it("rejects effort before automatic tenant/provider resolution or local CLI", async () => {
    await expect(runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], tenantId: "tenant-1", reasoningEffort: "high"} as any)).rejects.toMatchObject({status: 400});
    expect(aiConfigFindMany).not.toHaveBeenCalled(); expect(chatCompletionMock).not.toHaveBeenCalled();
  });
  it("rejects a model override outside the exact profile before dialing", async () => {
    await expect(runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], aiConfigOverride: exact, model: "glm-4.7", reasoningEffort: "high"} as any)).rejects.toMatchObject({status: 400});
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });
  it("rejects explicit effort combined with a failover chain before dialing", async () => {
    await expect(runProviderAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], reasoningEffort: "high"} as any, exact,
      {chain: [{provider: "GROQ", source: "byok-fallback", config: GROQ_CONFIG}], source: "byok-default", tenantId: "tenant-1"})).rejects.toMatchObject({status: 400});
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });
});

const GROQ_CONFIG: AIClientConfig = {
  provider: "GROQ",
  model: "llama-3.3-70b-versatile",
  apiKey: "gsk-test",
};

const GOV: AgentGovContext = {
  tenantId: "tenant-1",
  companyId: "co-1",
  runId: "run-1",
  runStepId: "rs-1",
};

function completion(partial: Partial<ChatCompletionResult>): ChatCompletionResult {
  return {
    content: "",
    inputTokens: 10,
    outputTokens: 5,
    model: "llama-3.3-70b-versatile",
    provider: "GROQ",
    stopReason: "stop",
    ...partial,
  };
}

/** Seed tenant-1 with a single default BYOK row matching `cfg` — the T7
 * chain builder (real code) resolves it to the chain head, which is what
 * the pre-T7 getTenantAIConfig mock used to hand the loop directly. */
function seedTenantProvider(cfg: AIClientConfig): void {
  aiConfigFindMany.mockResolvedValue([
    {
      id: "cfg-1",
      tenantId: "tenant-1",
      provider: cfg.provider,
      model: cfg.model,
      encryptedApiKey: cfg.apiKey ? `enc:${cfg.apiKey}` : null,
      baseUrl: cfg.baseUrl ?? null,
      isDefault: true,
      fallbackOrder: null,
      allowSystemFallback: false,
      createdAt: new Date(2026, 0, 1),
    },
  ]);
  decryptMock.mockImplementation((blob: string) => {
    if (blob === `enc:${cfg.apiKey}`) return cfg.apiKey;
    throw new Error("decrypt failed");
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  resetProviderCircuits();
  envMock.ANTHROPIC_API_KEY = "sk-ant-system-key";
  seedTenantProvider({ ...GROQ_CONFIG });
  tenantFindUnique.mockResolvedValue({ plan: "PRO" });
  activityLogCreate.mockResolvedValue({});
  steeringFindMany.mockReset();
  recordReplyMock.mockReset();
  steeringFindMany.mockResolvedValue([]);
  steeringUpdateMany.mockResolvedValue({ count: 0 });
  executeToolMock.mockResolvedValue({ status: "SUCCESS", output: { ok: true }, durationMs: 3 });
  tryConsumeTrialRunMock.mockResolvedValue(null);
});

// ── 2-turn native tool loop on a non-Anthropic provider ──

describe("unified loop — native tool-use on non-Anthropic provider", () => {
  it("runs a real multi-turn loop: executes tools via governed executeTool and feeds results back", async () => {
    executeToolMock.mockResolvedValue({
      status: "SUCCESS",
      output: { time: "14:00" },
      durationMs: 7,
    });
    chatCompletionMock
      .mockResolvedValueOnce(
        completion({
          content: "Checking the clock.",
          toolCalls: [{ id: "c1", name: "get_time", argumentsJson: '{"timezone":"UTC"}' }],
          stopReason: "tool_calls",
          inputTokens: 100,
          outputTokens: 50,
          toolUseMode: "native",
        }),
      )
      .mockResolvedValueOnce(
        completion({ content: "It is 14:00 UTC.", inputTokens: 120, outputTokens: 30 }),
      );

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "what time is it?",
      toolNames: ["get_time"],
      model: "claude-sonnet-4-20250514", // composer default — incompatible with GROQ
      tenantId: "tenant-1",
      govContext: GOV,
    });

    // Loop shape
    expect(result.turns).toHaveLength(2);
    expect(result.finalContent).toBe("It is 14:00 UTC.");
    expect(result.totalToolCalls).toBe(1);
    expect(result.toolUseMode).toBe("native");
    expect(result.turns[0].stopReason).toBe("tool_use");
    expect(result.turns[0].toolCalls[0]).toMatchObject({
      id: "c1",
      name: "get_time",
      input: { timezone: "UTC" },
      output: { time: "14:00" },
    });

    // Governed execution with parsed args + gov context
    expect(executeToolMock).toHaveBeenCalledExactlyOnceWith("get_time", { timezone: "UTC" }, GOV);

    // Model hierarchy (§2.4): incompatible Agent.model skipped → tenant model
    const firstCallConfig = chatCompletionMock.mock.calls[0][0] as AIClientConfig;
    expect(firstCallConfig.model).toBe("llama-3.3-70b-versatile");

    // Native tools travel on the wire
    expect((chatCompletionMock.mock.calls[0][4] as { tools?: unknown[] }).tools).toHaveLength(1);

    // Canonical transcript round-trip: assistant toolCalls + role:"tool" result
    const secondMessages = chatCompletionMock.mock.calls[1][2] as Array<Record<string, unknown>>;
    expect(secondMessages).toEqual([
      { role: "user", content: "what time is it?" },
      {
        role: "assistant",
        content: "Checking the clock.",
        toolCalls: [{ id: "c1", name: "get_time", argumentsJson: '{"timezone":"UTC"}' }],
      },
      { role: "tool", toolCallId: "c1", content: JSON.stringify({ time: "14:00" }) },
    ]);

    // Real modelPricing cost (llama-3.3-70b @ $0.59/$0.79 per M) — not $2/$8
    const expected = (220 / 1_000_000) * 0.59 + (80 / 1_000_000) * 0.79;
    expect(result.totalCostUsd).toBeCloseTo(expected, 9);
  });

  it("a long GPT-6 prompt costs the higher rate, a short one the base rate", async () => {
    const cost = async (inputTokens: number) => {
      chatCompletionMock.mockResolvedValueOnce(completion({ content: "ok", provider: "OPENAI", model: "gpt-6-sol", inputTokens, outputTokens: 1000 }));
      return (await runProviderAgentLoop({ systemPrompt: "s", userMessage: "u", toolNames: [] },
        { ...GROQ_CONFIG, provider: "OPENAI", model: "gpt-6-sol" })).totalCostUsd;
    };
    expect(await cost(272_000)).toBeCloseTo(0.554, 9);
    expect(await cost(300_000)).toBeCloseTo(1.215, 9);
  });

  it("a reported cache part has its own price also without a hold, and the turn carries it", async () => {
    chatCompletionMock.mockResolvedValueOnce(completion({ content: "ok", provider: "OPENAI", model: "gpt-6-sol", inputTokens: 1000, outputTokens: 100,
      cacheWriteTokens: 600, cacheReadTokens: 300 }));
    const result = await runProviderAgentLoop({ systemPrompt: "s", userMessage: "u", toolNames: [] }, { ...GROQ_CONFIG, provider: "OPENAI", model: "gpt-6-sol" });
    // 100 at $2, 600 at $2.50, 300 at $0.20, 100 out at $10.
    expect(result.totalCostUsd).toBe(0.00276);
    expect(result.turns[0]).toMatchObject({ inputTokens: 1000, cacheWriteTokens: 600, cacheReadTokens: 300 });
  });

  it("names a chosen model the provider does not know, and says nothing when the choice ran", async () => {
    const run = async (model?: string) => {
      chatCompletionMock.mockResolvedValueOnce(completion({ content: "ok" }));
      return runProviderAgentLoop({ systemPrompt: "s", userMessage: "u", toolNames: [], ...(model === undefined ? {} : { model }) }, GROQ_CONFIG);
    };
    expect(await run("claude-sonnet-5-5")).toMatchObject({ finalContent: "ok", model: GROQ_CONFIG.model, unknownModel: "claude-sonnet-5-5" });
    for (const quiet of [undefined, "", "  ", GROQ_CONFIG.model]) expect(await run(quiet)).not.toHaveProperty("unknownModel");
  });

  it("an answer that was held back without a text says so instead of ending empty", async () => {
    chatCompletionMock.mockResolvedValueOnce(completion({ content: "", stopReason: "refused" }));
    const result = await runProviderAgentLoop({ systemPrompt: "s", userMessage: "u", toolNames: [] }, GROQ_CONFIG);
    expect(result.finalContent).toBe("[The provider held the answer back and gave no text.]");
  });
});

// ── Steering drain ──

describe("unified loop — steering drain (v2 moat, every provider)", () => {
  it("injects pending STEER messages into the transcript and publishes STEERING_APPLIED", async () => {
    steeringFindMany
      .mockResolvedValueOnce([
        {
          id: "s1",
          kind: "STEER",
          content: "focus on the EU market",
          targetAgentId: null,
        },
      ])
      .mockResolvedValue([]);
    checkpointWrite.mockResolvedValueOnce({ count: 1 });
    chatCompletionMock.mockResolvedValue(completion({ content: "ok" }));

    await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "do the task",
      toolNames: [],
      tenantId: "tenant-1",
      govContext: GOV,
    });

    const messages = chatCompletionMock.mock.calls[0][2] as Array<{ role: string; content: string }>;
    expect(messages[messages.length - 1].content).toContain(
      "[Operator steering]: focus on the EU market",
    );
    expect(steeringUpdateMany).toHaveBeenCalledOnce();
    expect(publishRunEventMock).toHaveBeenCalledWith(
      "run-1",
      expect.objectContaining({ type: "STEERING_APPLIED" }),
    );
  });
});

describe("unified loop — assistant chat reply (BRA-UX-API-05b)", () => {
  const steerRow = { id: "s1", kind: "STEER", content: "shorten it", targetAgentId: null };
  const run = (toolNames: string[] = []) => runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames, tenantId: "tenant-1", govContext: GOV });
  it("records the turn's own text for a drained steer (no extra LLM call)", async () => {
    steeringFindMany.mockResolvedValueOnce([steerRow]).mockResolvedValue([]);
    chatCompletionMock.mockResolvedValue(completion({ content: "done, shortened" }));
    await run();
    expect(chatCompletionMock).toHaveBeenCalledTimes(1);
    expect(recordReplyMock).toHaveBeenCalledOnce();
    expect(recordReplyMock.mock.calls[0][1]).toMatchObject({ tenantId: GOV.tenantId, runId: "run-1", content: "done, shortened", steers: [{ kind: "STEER", content: "shorten it" }] });
    // BRA-204 F3: the reply unit runs on tenantTx (tenantTxDb), never on the extended `prisma` client.
    expect(recordReplyMock.mock.calls[0][0]).toBe(tenantTxDb);
  });
  it("no steer -> no reply", async () => {
    steeringFindMany.mockResolvedValue([]);
    chatCompletionMock.mockResolvedValue(completion({ content: "ok" }));
    await run();
    expect(recordReplyMock).not.toHaveBeenCalled();
  });
  it("over budget -> no reply written", async () => {
    steeringFindMany.mockResolvedValueOnce([steerRow]).mockResolvedValue([]);
    chatCompletionMock.mockResolvedValue(completion({ content: "spendy", model: "gpt-4-turbo", provider: "OPENAI", inputTokens: 100_000, outputTokens: 50_000 }));
    await runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [], tenantId: "tenant-1", govContext: GOV, budgetUsd: 1 } as never);
    expect(recordReplyMock).not.toHaveBeenCalled();
  });
  it("tool turn -> no write; later tool-free turn -> ONE reply bound to all accumulated steers", async () => {
    steeringFindMany.mockResolvedValueOnce([steerRow]).mockResolvedValueOnce([{ ...steerRow, id: "s2", content: "and add a summary" }]).mockResolvedValue([]);
    chatCompletionMock
      .mockResolvedValueOnce(completion({ content: "narration", toolCalls: [{ id: "c1", name: "get_time", argumentsJson: "{}" }], stopReason: "tool_calls" }))
      .mockResolvedValueOnce(completion({ content: "final answer" }));
    await run(["get_time"]);
    expect(recordReplyMock).toHaveBeenCalledOnce();
    expect(recordReplyMock.mock.calls[0][1]).toMatchObject({ content: "final answer" });
    expect(recordReplyMock.mock.calls[0][1].steers.map((s: any) => s.content)).toEqual(["shorten it", "and add a summary"]);
  });
  it("tool turn that never reaches a tool-free turn -> no write", async () => {
    steeringFindMany.mockResolvedValueOnce([steerRow]).mockResolvedValue([]);
    chatCompletionMock.mockResolvedValue(completion({ content: "narr", toolCalls: [{ id: "c1", name: "get_time", argumentsJson: "{}" }], stopReason: "tool_calls" }));
    await runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"], tenantId: "tenant-1", govContext: GOV, maxTurns: 1 } as never);
    expect(recordReplyMock).not.toHaveBeenCalled();
  });
  it("PENDING_APPROVAL tool result -> no write", async () => {
    steeringFindMany.mockResolvedValueOnce([steerRow]).mockResolvedValue([]);
    executeToolMock.mockResolvedValue({ status: "PENDING_APPROVAL", output: {}, durationMs: 1, approvalId: "ap1" });
    chatCompletionMock.mockResolvedValue(completion({ content: "narr", toolCalls: [{ id: "c1", name: "get_time", argumentsJson: "{}" }], stopReason: "tool_calls" }));
    await runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"], tenantId: "tenant-1", govContext: GOV, maxTurns: 1 } as never);
    expect(recordReplyMock).not.toHaveBeenCalled();
  });
  it("recorder failure never breaks the loop", async () => {
    steeringFindMany.mockResolvedValueOnce([steerRow]).mockResolvedValue([]);
    recordReplyMock.mockRejectedValueOnce(new Error("db down"));
    chatCompletionMock.mockResolvedValue(completion({ content: "fine" }));
    const r = await run();
    expect(r.finalContent).toBe("fine");
  });
});

// ── Budget stop with real pricing ──

describe("unified loop — budget stop (real modelPricing, §2.6)", () => {
  it.each([1, 2.5])("stops at or above $%s even when the model wants more tools", async (budgetUsd) => {
    // gpt-4-turbo @ $10/$30 per M: 100k in + 50k out = $2.50 > $1 budget
    chatCompletionMock.mockResolvedValue(
      completion({
        content: "spendy",
        model: "gpt-4-turbo",
        provider: "OPENAI",
        toolCalls: [{ id: "c1", name: "get_time", argumentsJson: "{}" }],
        stopReason: "tool_calls",
        inputTokens: 100_000,
        outputTokens: 50_000,
      }),
    );
    seedTenantProvider({
      provider: "OPENAI",
      model: "gpt-4-turbo",
      apiKey: "sk-oai",
    });

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: ["get_time"],
      budgetUsd,
      tenantId: "tenant-1",
      govContext: GOV,
    });

    expect(result.turns).toHaveLength(1);
    expect(result.totalCostUsd).toBeCloseTo(2.5, 6);
    // The overspending turn's tools still executed (legacy ordering kept)
    expect(executeToolMock).toHaveBeenCalledTimes(1);
  });

  it("prices unknown non-Anthropic models fail-expensive (gpt-4-turbo class $10/$30)", async () => {
    chatCompletionMock.mockResolvedValue(
      completion({ content: "?", model: "mystery-model-9", inputTokens: 1_000_000, outputTokens: 1_000_000 }),
    );

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      tenantId: "tenant-1",
    });

    expect(result.totalCostUsd).toBeCloseTo(40, 6);
  });

  it("prices local providers at $0 (own hardware)", async () => {
    seedTenantProvider({
      provider: "OLLAMA",
      model: "qwen2.5:7b",
      apiKey: "",
    });
    chatCompletionMock.mockResolvedValue(
      completion({
        content: "local",
        model: "qwen2.5:7b",
        provider: "OLLAMA",
        inputTokens: 500_000,
        outputTokens: 500_000,
      }),
    );

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      tenantId: "tenant-1",
    });

    expect(result.totalCostUsd).toBe(0);
  });
});

// ── Prompt fallback ──

describe("unified loop — ToolsUnsupportedError → prompt-embedded fallback", () => {
  it("downgrades to a single prompt-embedded shot and marks toolUseMode", async () => {
    chatCompletionMock
      .mockRejectedValueOnce(
        new ToolsUnsupportedError("OLLAMA", "gemma3:4b", "does not support tools"),
      )
      .mockResolvedValueOnce(completion({ content: "best-effort answer", model: "gemma3:4b", provider: "OLLAMA" }));
    seedTenantProvider({
      provider: "OLLAMA",
      model: "gemma3:4b",
      apiKey: "",
    });

    const result = await runAgentLoop({
      systemPrompt: "base prompt",
      userMessage: "go",
      toolNames: ["get_time"],
      tenantId: "tenant-1",
    });

    expect(result.toolUseMode).toBe("prompt-fallback");
    expect(result.turns).toHaveLength(1);
    expect(result.finalContent).toBe("best-effort answer");

    // Second call: tools embedded in the system prompt, none on the wire
    const retrySystem = chatCompletionMock.mock.calls[1][1] as string;
    expect(retrySystem).toContain("Available tools:");
    expect(retrySystem).toContain("- get_time: Return the current time for a timezone");
    const retryOptions = chatCompletionMock.mock.calls[1][4] as { tools?: unknown[] };
    expect(retryOptions.tools).toBeUndefined();
  });

  it("rethrows non-capability errors instead of downgrading", async () => {
    chatCompletionMock.mockRejectedValue(new Error("GROQ API error 401: invalid key"));

    await expect(
      runProviderAgentLoop(
        { systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"] },
        { ...GROQ_CONFIG },
      ),
    ).rejects.toThrow(/401/);
  });
});

// ── maxTokens threading (A8) ──

describe("unified loop — maxTokens travels to the wire", () => {
  it("passes config.maxTokens through (hardcoded 4096 removed)", async () => {
    chatCompletionMock.mockResolvedValue(completion({ content: "ok" }));

    await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      maxTokens: 512,
      tenantId: "tenant-1",
    });

    expect(chatCompletionMock.mock.calls[0][3]).toBe(512);
  });

  it("defaults to 4096 when unset", async () => {
    chatCompletionMock.mockResolvedValue(completion({ content: "ok" }));

    await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      tenantId: "tenant-1",
    });

    expect(chatCompletionMock.mock.calls[0][3]).toBe(4096);
  });
});

// ── Hosted-trial removal compatibility ──

describe("unified loop — BYOK/local-only entry", () => {
  it("fails closed without tenant-owned config and never reserves or commits a hosted trial", async () => {
    aiConfigFindMany.mockResolvedValue([]);
    tenantFindUnique.mockResolvedValue({ plan: "FREE" });
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-trial" },
      remainingBefore: 3,
      remainingAfter: 2,
    });
    await expect(
      runAgentLoop({
        systemPrompt: "sys",
        userMessage: "go",
        toolNames: ["get_time"],
        maxTurns: 10,
        tenantId: "tenant-1",
        govContext: GOV,
      }),
    ).rejects.toThrow(/No AI provider configured/);

    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(commitTrialRunMock).not.toHaveBeenCalled();
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });
});

// ── aiConfigOverride (E2/T5 — D-010 bench provider forcing) ──

describe("runAgentLoop — aiConfigOverride skips tenant resolution", () => {
  it("forces the exact provider config through to chatCompletion's provider switch", async () => {
    chatCompletionMock.mockResolvedValue(
      completion({ content: "forced", provider: "DEEPSEEK", model: "deepseek-chat" }),
    );

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      // tenantId present on purpose — the override must still win and the
      // tenant/trial resolution paths must never be consulted.
      tenantId: "tenant-1",
      model: "deepseek-chat",
      aiConfigOverride: { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "bench-env-key" },
    });

    // Tenant resolution never consulted: no row lookup, no trial check.
    expect(aiConfigFindMany).not.toHaveBeenCalled();
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    // The override config is what reaches the chatCompletion provider switch.
    const cfg = chatCompletionMock.mock.calls[0][0] as AIClientConfig;
    expect(cfg).toMatchObject({
      provider: "DEEPSEEK",
      model: "deepseek-chat",
      apiKey: "bench-env-key",
    });
    // The loop reports the actually-used provider/model back (bench
    // persists these on the BenchRun row).
    expect(result.provider).toBe("DEEPSEEK");
    expect(result.model).toBe("deepseek-chat");
  });

  it("resolves the model hierarchy against the OVERRIDE provider (incompatible agent model falls to the override model)", async () => {
    chatCompletionMock.mockResolvedValue(completion({ content: "ok", provider: "GROQ" }));

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      model: "claude-sonnet-4-20250514", // incompatible with GROQ → skipped
      aiConfigOverride: { provider: "GROQ", model: "llama-3.1-8b-instant", apiKey: "gsk-bench" },
    });

    const cfg = chatCompletionMock.mock.calls[0][0] as AIClientConfig;
    expect(cfg.model).toBe("llama-3.1-8b-instant");
    expect(result.model).toBe("llama-3.1-8b-instant");
  });
});

// ── System-path guard parity ──

describe("unified loop — tenant-less system key is OFF (MAL-01, founder spending policy)", () => {
  it.each([["absent", ""], ["present", "sk-ant-synthetic-system-key"]])(
    "refuses a tenant-less loop before any provider call when the system key is %s",
    async (_label, key) => {
      const previous = envMock.ANTHROPIC_API_KEY;
      envMock.ANTHROPIC_API_KEY = key;
      try {
      await expect(
        runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [] }),
      ).rejects.toMatchObject({ name: "Error", reason: "platform-off" });
      expect(chatCompletionMock).not.toHaveBeenCalled();
      } finally { envMock.ANTHROPIC_API_KEY = previous; }
    },
  );
  it("an override without a key still throws the historical 'not initialized' error", async () => {
    await expect(
      runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [],
        aiConfigOverride: { provider: "ANTHROPIC", model: "claude-sonnet-5-5", apiKey: "" } }),
    ).rejects.toThrow(/Anthropic API client not initialized/);
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });
});

// ── Model hierarchy (§2.4 / F-020) ──

describe("resolveModelForProvider — Agent.model > tenant model > provider default", () => {
  it("uses a catalogue-compatible agent model", () => {
    expect(
      resolveModelForProvider("GROQ", "llama-3.1-8b-instant", "llama-3.3-70b-versatile"),
    ).toBe("llama-3.1-8b-instant");
  });

  it("skips an incompatible agent model (composer default claude-* on GROQ)", () => {
    expect(
      resolveModelForProvider("GROQ", "claude-sonnet-4-20250514", "llama-3.3-70b-versatile"),
    ).toBe("llama-3.3-70b-versatile");
  });

  it("falls to the provider default when neither agent nor tenant model applies", () => {
    expect(resolveModelForProvider("DEEPSEEK", "claude-sonnet-4-20250514", undefined)).toBe(
      "deepseek-flash",
    );
    expect(resolveModelForProvider("GROQ", undefined, null)).toBe("openai/gpt-oss-120b");
  });

  it("accepts legacy claude ids on ANTHROPIC and honours the tenant model otherwise", () => {
    expect(
      resolveModelForProvider("ANTHROPIC", "claude-3-5-sonnet-20241022", "claude-haiku-4-5-20251001"),
    ).toBe("claude-3-5-sonnet-20241022");
    expect(resolveModelForProvider("ANTHROPIC", "gpt-4o", "claude-haiku-4-5-20251001")).toBe(
      "claude-haiku-4-5-20251001",
    );
  });

  it("local providers are open-ended EXCEPT for cloud-catalogue ids (§2.4 guard)", () => {
    // user-pulled tag passes freely
    expect(resolveModelForProvider("OLLAMA", "my-finetune:7b", "gemma3:4b")).toBe("my-finetune:7b");
    // composer default claude-* must NOT be sent to Ollama
    expect(resolveModelForProvider("OLLAMA", "claude-sonnet-4-20250514", "gemma3:4b")).toBe(
      "gemma3:4b",
    );
    expect(resolveModelForProvider("LMSTUDIO", "gpt-4o", undefined)).toBe("google/gemma-3-4b-it");
  });
});


describe("exact selected requests forbid provider-returned tools before dispatch", () => {
  it.each([false, true])("rejects an unsolicited registered tool before ungoverned/governed dispatch (governed=%s)", async governed => {
    chatCompletionMock.mockReset().mockResolvedValue(completion({content: "Synthetic answer", stopReason: "tool_calls",
      toolCalls: [{id: "unsolicited", name: "get_time", argumentsJson: '{"timezone":"UTC"}'}]}));
    await expect(runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], maxTurns: 1,
      aiConfigOverride: GROQ_CONFIG, rejectToolCalls: true, ...(governed ? {govContext: GOV} : {})})).rejects.toThrow("Tool calls are not allowed");
    expect(chatCompletionMock).toHaveBeenCalledOnce();
    expect(chatCompletionMock.mock.calls[0][4]?.tools).toBeUndefined();
    expect(registryToolHandler).not.toHaveBeenCalled(); expect(executeToolMock).not.toHaveBeenCalled();
  });
  it("also prevents request-scoped dynamic tool handlers from executing", async () => {
    const handler = vi.fn();
    chatCompletionMock.mockReset().mockResolvedValue(completion({stopReason: "tool_calls",
      toolCalls: [{id: "dynamic", name: "dynamic_tool", argumentsJson: "{}"}]}));
    await expect(runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], maxTurns: 1,
      aiConfigOverride: GROQ_CONFIG, rejectToolCalls: true,
      extraTools: new Map([["dynamic_tool", {name: "dynamic_tool", description: "Synthetic", inputSchema: {type: "object"}, handler}]]),
    })).rejects.toThrow("Tool calls are not allowed");
    expect(handler).not.toHaveBeenCalled(); expect(executeToolMock).not.toHaveBeenCalled();
    expect(chatCompletionMock).toHaveBeenCalledOnce();
  });
  it("cannot enter an unguarded local/automatic runner when rejection was requested", async () => {
    chatCompletionMock.mockReset();
    await expect(runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], rejectToolCalls: true})).rejects.toThrow("requires aiConfigOverride");
    expect(aiConfigFindMany).not.toHaveBeenCalled(); expect(chatCompletionMock).not.toHaveBeenCalled();
  });
});


// These exercise the real shared loop and real caller orchestration. Only the
// provider response and persistence are synthetic; no external calls are made.
describe("implicit zero-capability requests", () => {
  function unsolicited(argumentsJson = '{"timezone":"UTC"}') {
    return completion({content: "Synthetic provider reply", stopReason: "tool_calls",
      toolCalls: [{id: "unsolicited", name: "get_time", argumentsJson}]});
  }
  it.each([
    {mode: "override", governed: false, emptyMap: false},
    {mode: "override", governed: true, emptyMap: true},
    {mode: "tenant", governed: false, emptyMap: true},
    {mode: "tenant", governed: true, emptyMap: false},
    {mode: "direct", governed: false, emptyMap: true},
  ])("rejects unsolicited calls for $mode with governed=$governed / emptyMap=$emptyMap", async ({mode, governed, emptyMap}) => {
    chatCompletionMock.mockReset().mockResolvedValue(unsolicited());
    const config = {systemPrompt: "system", userMessage: "question", toolNames: [], maxTurns: 1,
      rejectToolCalls: false, ...(governed ? {govContext: GOV} : {}), ...(emptyMap ? {extraTools: new Map()} : {})};
    const pending = mode === "direct" ? runProviderAgentLoop(config, GROQ_CONFIG)
      : runAgentLoop({...config, ...(mode === "override" ? {aiConfigOverride: GROQ_CONFIG} : mode === "tenant" ? {tenantId: "tenant-1"} : {})});
    const observed = await pending.then(() => ({rejected: false, message: ""}), error => ({rejected: true, message: error.message}));
    expect({rejected: observed.rejected, registryCalls: registryToolHandler.mock.calls.length, governedCalls: executeToolMock.mock.calls.length})
      .toEqual({rejected: true, registryCalls: 0, governedCalls: 0});
    expect(observed.message).toContain("Tool calls are not allowed");
    expect(chatCompletionMock).toHaveBeenCalledOnce();
    expect(registryToolHandler).not.toHaveBeenCalled(); expect(executeToolMock).not.toHaveBeenCalled();
    expect(activityLogCreate).not.toHaveBeenCalled();
  });
  it("rejects multiple calls with malformed/object-like argument encodings before any handler", async () => {
    chatCompletionMock.mockReset().mockResolvedValue(completion({toolCalls: [
      {id: "malformed", name: "get_time", argumentsJson: "{"},
      {id: "array", name: "get_time", argumentsJson: "[]"},
    ]}));
    await expect(runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], aiConfigOverride: GROQ_CONFIG})).rejects.toThrow("Tool calls are not allowed");
    expect(registryToolHandler).not.toHaveBeenCalled(); expect(executeToolMock).not.toHaveBeenCalled();
  });
  it("keeps normal text replies working without an explicit flag", async () => {
    chatCompletionMock.mockReset().mockResolvedValue(completion({content: "Ordinary tools-free answer"}));
    const result = await runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], tenantId: "tenant-1"});
    expect(result.finalContent).toBe("Ordinary tools-free answer"); expect(result.totalToolCalls).toBe(0);
    expect(chatCompletionMock).toHaveBeenCalledOnce(); expect(executeToolMock).not.toHaveBeenCalled();
  });
  it("preserves a connector-only governed request with empty static toolNames", async () => {
    const extraTools = new Map([["connector_read", {name: "connector_read", description: "Synthetic connector", inputSchema: {type: "object"}, handler: vi.fn()}]]);
    chatCompletionMock.mockReset().mockResolvedValue(completion({toolCalls: [{id: "allowed", name: "connector_read", argumentsJson: "{}"}]}));
    const result = await runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], extraTools,
      govContext: GOV, aiConfigOverride: GROQ_CONFIG, maxTurns: 1});
    expect(result.totalToolCalls).toBe(1);
    expect(executeToolMock).toHaveBeenCalledWith("connector_read", {}, expect.objectContaining({...GOV, extraTools}));
    expect(chatCompletionMock.mock.calls[0][4].tools).toEqual([expect.objectContaining({name: "connector_read"})]);
  });
  it("BRA-243: a governed model that calls a connector tool it was not offered is refused and nothing runs", async () => {
    const offered = new Map([["mcp_x_read", {name: "mcp_x_read", description: "Offered", inputSchema: {type: "object"}, handler: vi.fn()}]]);
    executeToolMock.mockReset();
    chatCompletionMock.mockReset().mockResolvedValueOnce(completion({toolCalls: [{id: "bad", name: "mcp_x_delete_all", argumentsJson: "{}"}]}))
      .mockResolvedValue(completion({content: "done"}));
    const result = await runAgentLoop({systemPrompt: "system", userMessage: "question", toolNames: [], extraTools: offered,
      govContext: GOV, aiConfigOverride: GROQ_CONFIG, maxTurns: 2});
    expect(executeToolMock).not.toHaveBeenCalled();
    expect(chatCompletionMock.mock.calls[0][4].tools.map((t: {name: string}) => t.name)).toEqual(["mcp_x_read"]);
    expect(result.turns[0].toolCalls[0]).toMatchObject({name: "mcp_x_delete_all", output: null, error: expect.stringContaining("not in this agent's allowed tool list")});
  });
  it("rejects an unsolicited call through the actual legacy cascade service", async () => {
    chatCompletionMock.mockReset().mockResolvedValue(unsolicited());
    await expect(runTenantCascade("tenant-1", "Synthetic question")).rejects.toThrow("Tool calls are not allowed");
    expect(chatCompletionMock).toHaveBeenCalledOnce(); expect(registryToolHandler).not.toHaveBeenCalled();
  });
  function twoProviders() {
    aiConfigFindMany.mockResolvedValue([GROQ_CONFIG, {provider: "OPENAI", model: "gpt-4o", apiKey: "synthetic"}].map((config, i) => ({
      ...config, id: `cfg-${i}`, tenantId: "tenant-1", encryptedApiKey: "not-resolved-by-mocked-provider",
      baseUrl: null, isDefault: i === 0, fallbackOrder: i, allowSystemFallback: false, createdAt: new Date(2026, 0, i + 1),
    })));
  }
  it("contains actual Compare candidate and synthesis tool replies with existing partial-result semantics", async () => {
    twoProviders();
    chatCompletionMock.mockReset().mockResolvedValueOnce(unsolicited())
      .mockResolvedValueOnce(completion({content: "Clean surviving candidate"})).mockResolvedValueOnce(unsolicited());
    const result = await compareAcrossModels("tenant-1", "Synthetic question");
    expect(result.perModel).toHaveLength(1); expect(result.failed).toHaveLength(1);
    expect(result.synthesisStatus).toBe("unavailable"); expect(result.finalAnswer).toBe("Clean surviving candidate");
    expect(chatCompletionMock).toHaveBeenCalledTimes(3);
    expect(registryToolHandler).not.toHaveBeenCalled(); expect(executeToolMock).not.toHaveBeenCalled();
  });
  it("contains actual Compare debate tool replies while retaining original clean candidates", async () => {
    twoProviders();
    chatCompletionMock.mockReset().mockResolvedValueOnce(completion({content: "Candidate one"}))
      .mockResolvedValueOnce(completion({content: "Candidate two"})).mockResolvedValueOnce(unsolicited()).mockResolvedValueOnce(unsolicited())
      .mockResolvedValueOnce(completion({content: '{"synthesis":"ok","consensus":[],"disagreements":[],"finalAnswer":"Merged"}'}));
    const result = await compareAcrossModels("tenant-1", "Synthetic question", {debateRounds: 1});
    expect(result.perModel.map(candidate => candidate.answer)).toEqual(["Candidate one", "Candidate two"]);
    expect(result.finalAnswer).toBe("Merged"); expect(chatCompletionMock).toHaveBeenCalledTimes(5);
    expect(registryToolHandler).not.toHaveBeenCalled(); expect(executeToolMock).not.toHaveBeenCalled();
  });
  it.each(["candidate", "judge"])("rejects unsolicited calls through the actual bench %s", async stage => {
    benchSuiteFindUnique.mockResolvedValue({id: "synthetic-suite", tasks: [{id: "task", prompt: "Synthetic", rubric: "Synthetic"}], maxScorePerTask: 10});
    chatCompletionMock.mockReset();
    if (stage === "judge") chatCompletionMock.mockResolvedValueOnce(completion({content: "Clean candidate"}));
    chatCompletionMock.mockResolvedValueOnce(unsolicited()).mockResolvedValue(completion({content: '{"score":8,"notes":"Synthetic"}'}));
    benchRunCreate.mockResolvedValue({id: "synthetic-bench"});
    await expect(runBenchSuite({suiteSlug: "synthetic-suite", provider: "OLLAMA", model: "synthetic-local-model"})).rejects.toThrow("Tool calls are not allowed");
    expect(chatCompletionMock).toHaveBeenCalledTimes(stage === "judge" ? 2 : 1);
    // BRA-P1-05-N2: the failed run leaves exactly one FAILED audit row (constant code, no raw error).
    expect(benchRunCreate).toHaveBeenCalledTimes(1);
    const row = benchRunCreate.mock.calls[0][0].data;
    expect(row).toMatchObject({status: "FAILED", errorCode: "RUN_ERROR", scoresByTask: [], scoreNormalised: 0});
    expect(JSON.stringify(row)).not.toContain("Tool calls are not allowed");
    expect(row.notes).toBeUndefined();
    expect(registryToolHandler).not.toHaveBeenCalled(); expect(executeToolMock).not.toHaveBeenCalled();
  });
});

describe("BRA-316 resumed dispatch", () => {
  const loop = (assertResumeClaim: () => Promise<void>) => runProviderAgentLoop({
    systemPrompt: "system", userMessage: "clock", toolNames: ["get_time"],
    govContext: { ...GOV, assertResumeClaim },
  }, GROQ_CONFIG);
  beforeEach(() => {
    chatCompletionMock.mockReset().mockResolvedValue(completion({ content: "ok" }));
    executeToolMock.mockReset().mockResolvedValue({ status: "COMPLETED", output: {}, durationMs: 0 });
  });
  it("does not start a model call after takeover", async () => {
    const lost = new ResumeClaimError(true);
    await expect(loop(vi.fn().mockRejectedValue(lost))).rejects.toBe(lost);
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });
  it("rechecks before a tool fallback on the same provider", async () => {
    let active = true;
    chatCompletionMock.mockImplementationOnce(async () => {
      active = false;
      throw new ToolsUnsupportedError("GROQ", GROQ_CONFIG.model, "synthetic rejection");
    });
    await expect(loop(async () => { if (!active) throw new ResumeClaimError(true); })).rejects.toThrow(ResumeClaimError);
    expect(chatCompletionMock).toHaveBeenCalledTimes(1);
  });
  it("does not dispatch tools requested by an in-flight model after takeover", async () => {
    let active = true;
    chatCompletionMock.mockImplementationOnce(async () => {
      active = false;
      return completion({
        toolCalls: [{ id: "c1", name: "get_time", argumentsJson: "{}" }],
        stopReason: "tool_calls", toolUseMode: "native",
      });
    });
    await expect(loop(async () => { if (!active) throw new ResumeClaimError(true); })).rejects.toThrow(ResumeClaimError);
    expect(executeToolMock).not.toHaveBeenCalled();
    expect(chatCompletionMock).toHaveBeenCalledTimes(1);
  });
});

it("BRA-316: a resumed provider retry checks ownership again after backoff", async () => {
  vi.useFakeTimers();
  try {
    let active = true;
    chatCompletionMock.mockReset().mockRejectedValueOnce(new Error("503"))
      .mockResolvedValue(completion({ content: "too late" }));
    const attempt = runProviderAgentLoop({
      systemPrompt: "sys", userMessage: "question", toolNames: [],
      govContext: { ...GOV, assertResumeClaim: async () => { if (!active) throw new ResumeClaimError(true); } },
    }, { provider: "GOOGLE", model: "gemini-2.0-flash", apiKey: "synthetic" });
    const check = expect(attempt).rejects.toThrow(ResumeClaimError);
    await vi.advanceTimersByTimeAsync(1);
    expect(chatCompletionMock).toHaveBeenCalledOnce();
    active = false;
    await vi.advanceTimersByTimeAsync(2000);
    await check;
    expect(chatCompletionMock).toHaveBeenCalledOnce();
  } finally { vi.useRealTimers(); }
});

describe("BIL-02: the picture of a look in the real loop", () => {
  const claude: AIClientConfig = { provider: "ANTHROPIC", model: "claude-sonnet-5-5", apiKey: randomUUID() };
  const bytes = Buffer.from("made-up picture");
  const data = bytes.toString("base64");
  const calls = (id: string, name: string) => completion({ provider: "ANTHROPIC", model: claude.model, stopReason: "tool_calls", toolUseMode: "native",
    toolCalls: [{ id, name, argumentsJson: '{"app":"a.b"}' }] });
  // What each request carried at the moment it was sent.
  const sent: string[][] = [];
  // What the model read, as it goes to Anthropic.
  const read: string[] = [];
  const carry = (then: () => ChatCompletionResult) => async (...a: unknown[]) => {
    sent.push((a[2] as { image?: { base64(): string | null } }[]).flatMap(m => m.image?.base64() ?? []));
    read.push(JSON.stringify(toAnthropicMessages(a[2] as ChatMessage[])));
    return then();
  };
  const answer = (then: () => ChatCompletionResult) => chatCompletionMock.mockImplementationOnce(carry(then));
  const end = () => completion({ provider: "ANTHROPIC", model: claude.model, content: "seen" });
  const setUp = async (allowed = async () => true) => {
    const { Picture, Sight } = await import("../sight");
    const { ownTool } = await import("../own-tool");
    const { answers } = await import("../../run/proposal-end");
    const sight = new Sight(allowed);
    let number = 0;
    executeToolMock.mockImplementation(async (name: string) => {
      if (name !== "computer_look") return { status: "SUCCESS", output: { ok: true }, durationMs: 1 };
      sight.hold(new Picture({ number: ++number, width: 16, height: 12, pngSha256: "ab".repeat(32), app: "a.b", window: null, computerId: null }, Buffer.from(bytes)));
      return { status: "SUCCESS", output: { status: "looked", message: answers.looked, picture: { number } }, durationMs: 1 };
    });
    const extraTools = new Map([["computer_look", ownTool({ name: "computer_look", description: "look", inputSchema: { type: "object" },
      meta: { requiresApproval: false, riskLevel: "low" }, handler: async () => ({}) })]]);
    return { sight, go: (config = claude) => runProviderAgentLoop({ systemPrompt: "s", userMessage: "write", toolNames: ["get_time"], extraTools,
      govContext: { ...GOV, sight }, maxTurns: 5 }, config) };
  };
  const claimed = () => read.map(r => /picture is attached/i.test(r));
  beforeEach(() => { sent.length = read.length = 0; chatCompletionMock.mockReset(); });

  it("is in the one request after its look, and in no other, no checkpoint and no result", async () => {
    const { sight, go } = await setUp();
    answer(() => calls("l1", "computer_look"));
    answer(() => calls("l2", "computer_look"));
    answer(() => calls("x", "get_time"));
    answer(end);
    checkpointWrite.mockClear();
    const result = await go();
    expect(sent).toEqual([[], [data], [data], []]);
    expect(claimed()).toEqual([false, true, true, false]);
    expect(sight.unused).toBe(true);
    expect(checkpointWrite).toHaveBeenCalled();
    expect(JSON.stringify([result, checkpointWrite.mock.calls, activityLogCreate.mock.calls])).not.toContain(data);
  });
  it("does not go out once looking was taken back, asked right before the send", async () => {
    const { sight, go } = await setUp(async () => false);
    answer(() => calls("l1", "computer_look"));
    answer(end);
    await go();
    expect(sent).toEqual([[], []]);
    expect(claimed()).toEqual([false, false]);
    expect(read[1]).toContain("was taken back");
    expect(sight.unused).toBe(false);
  });
  it("is not claimed by the request without tools", async () => {
    const { go } = await setUp();
    answer(() => calls("l1", "computer_look"));
    answer(() => { throw new ToolsUnsupportedError("ANTHROPIC", claude.model, "synthetic"); });
    answer(end);
    await go();
    expect(sent).toEqual([[], [data], []]);
    expect(claimed()).toEqual([false, true, false]);
  });
  it("is not claimed by the stored messages a handoff or a resume goes on with", async () => {
    const { answers } = await import("../../run/proposal-end");
    answer(end);
    await runProviderAgentLoop({ systemPrompt: "s", userMessage: "write", toolNames: ["get_time"], govContext: GOV, resumeMessages: [
      { role: "user", content: "write" }, { role: "assistant", content: "", toolCalls: [{ id: "l1", name: "computer_look", argumentsJson: "{}" }] },
      { role: "tool", toolCallId: "l1", content: JSON.stringify({ status: "looked", message: answers.looked, picture: { number: 1 } }) }] }, claude);
    expect(read[0]).toContain('"tool_result"');
    expect(claimed()).toEqual([false]);
  });
  it("does not go to a company the owner was not told about", async () => {
    const { go } = await setUp();
    answer(() => calls("l1", "computer_look"));
    answer(end);
    await go(GROQ_CONFIG);
    expect(sent).toEqual([[], []]);
  });
  it("is gone after a request that failed, and does not count as seen", async () => {
    const { sight, go } = await setUp();
    answer(() => calls("l1", "computer_look"));
    chatCompletionMock.mockImplementation(carry(() => { throw new Error("400 synthetic"); }));
    await expect(go()).rejects.toThrow();
    expect(sent.slice(0, 2)).toEqual([[], [data]]);
    expect(sent.slice(2).flat()).toEqual([]);
    expect(sight.unused).toBe(false);
  });
});

describe.each(["manager", "worker"] as const)("BRA-111 hierarchical %s model entry", (hierarchical) => {
  const config = () => ({
    systemPrompt: "system", userMessage: "clock", toolNames: ["get_time"],
    govContext: { ...GOV, hierarchical, claimStartedAt: new Date(1234), assertResumeClaim: vi.fn(async () => {}) },
  });
  const loop = () => runProviderAgentLoop(config(), GROQ_CONFIG);
  beforeEach(() => {
    runRead.mockReset().mockResolvedValue({ status: "RUNNING", handoffs: [] });
    checkpointWrite.mockReset().mockResolvedValue({ count: 1 });
    freezeLedger.mockReset().mockResolvedValue({ count: 1 });
    chatCompletionMock.mockReset().mockResolvedValue(completion({ content: "ok" }));
  });

  it.each(["PAUSED", "WAITING_APPROVAL", "CANCELLED", "FAILED", "COMPLETED", "PENDING"])(
    "does not drain steering or dial a %s run", async (status) => {
      runRead.mockResolvedValue({ status, handoffs: [] });
      await expect(loop()).rejects.toMatchObject({ name: "HandoffInterrupt", runStatus: status });
      expect(runRead).toHaveBeenCalledWith(expect.objectContaining({
        where: { id: GOV.runId, pipeline: { company: { tenantId: GOV.tenantId } } },
      }));
      expect(steeringFindMany).not.toHaveBeenCalled();
      expect(chatCompletionMock).not.toHaveBeenCalled();
      expect(checkpointWrite).toHaveBeenCalledOnce();
    },
  );

  it.each(["missing", "database unavailable"])("refuses a %s run without a provider fallback", async (reason) => {
    if (reason === "missing") runRead.mockResolvedValue(null);
    else runRead.mockRejectedValue(new Error("503 synthetic"));
    await expect(loop()).rejects.toThrow(ResumeClaimError);
    expect(chatCompletionMock).not.toHaveBeenCalled();
    expect(steeringFindMany).not.toHaveBeenCalled();
    expect(checkpointWrite).not.toHaveBeenCalled();
  });

  it("rechecks after steering before the first request", async () => {
    steeringFindMany.mockImplementationOnce(async () => {
      runRead.mockResolvedValue({ status: "PAUSED", handoffs: [] });
      return [];
    });
    await expect(loop()).rejects.toMatchObject({ name: "HandoffInterrupt", runStatus: "PAUSED" });
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });

  it("rejects takeover during the last run read before dispatch", async () => {
    const options = config();
    const lost = new ResumeClaimError(true);
    steeringFindMany.mockImplementationOnce(async () => {
      runRead.mockImplementationOnce(async () => {
        options.govContext.assertResumeClaim.mockRejectedValue(lost);
        return { status: "RUNNING", handoffs: [] };
      });
      return [];
    });
    await expect(runProviderAgentLoop(options, GROQ_CONFIG)).rejects.toBe(lost);
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });

  it.each([
    { target: GOV.runStepId, count: 1, writes: 1 },
    { target: "sibling", count: 1, writes: 0 },
    { target: GOV.runStepId, count: 0, writes: 0 },
  ])("stops on an open handoff and freezes only its owner (target $target, checkpoint count $count)", async ({ target, count, writes }) => {
    const options = config();
    const { tenantId, runId, runStepId, claimStartedAt } = options.govContext;
    runRead.mockResolvedValue({ status: "RUNNING", handoffs: [{ id: "handoff", runStepId: target, checkpoint: null }] });
    checkpointWrite.mockResolvedValue({ count });
    await expect(runProviderAgentLoop(options, GROQ_CONFIG)).rejects.toMatchObject({ name: "HandoffInterrupt" });
    expect(chatCompletionMock).not.toHaveBeenCalled();
    expect(checkpointWrite).toHaveBeenCalledOnce();
    expect(legacyFreeze).not.toHaveBeenCalled();
    expect(freezeLedger).toHaveBeenCalledTimes(writes);
    if (writes) expect(freezeLedger.mock.calls[0][0]).toMatchObject({
      where: {
        id: "handoff", tenantId, runId, runStepId, status: "OPEN", checkpoint: { equals: Prisma.DbNull },
        step: { status: "RUNNING", startedAt: claimStartedAt },
      },
      data: { checkpoint: { messages: [{ role: "user", content: "clock" }] } },
    });
  });

  it("stops the fallback request when a run ends during capability negotiation", async () => {
    chatCompletionMock.mockImplementationOnce(async () => {
      runRead.mockResolvedValue({ status: "CANCELLED", handoffs: [] });
      throw new ToolsUnsupportedError("GROQ", GROQ_CONFIG.model, "synthetic rejection");
    });
    await expect(loop()).rejects.toMatchObject({ name: "HandoffInterrupt", runStatus: "CANCELLED" });
    expect(chatCompletionMock).toHaveBeenCalledOnce();
  });

  it("rechecks on the wire transport's internal retry and preserves an approval stop latch", async () => {
    const options = config();
    const stop: { status: string | null } = { status: null };
    chatCompletionMock.mockImplementationOnce(async (_cfg, _sys, _messages, _tokens, callbacks) => {
      stop.status = "WAITING_APPROVAL";
      await callbacks.assertResumeClaim();
      return completion({ content: "too late" });
    });
    await expect(runProviderAgentLoop({
      ...options, govContext: { ...options.govContext, approvalStop: stop },
    }, GROQ_CONFIG)).rejects.toMatchObject({ name: "HandoffInterrupt", runStatus: "WAITING_APPROVAL" });
    expect(chatCompletionMock).toHaveBeenCalledOnce();
  });

  it("does not retry a stop as a provider failure after backoff", async () => {
    vi.useFakeTimers();
    try {
      chatCompletionMock.mockRejectedValueOnce(new Error("503"));
      const attempt = runProviderAgentLoop(config(), { provider: "GOOGLE", model: "gemini-2.0-flash", apiKey: "synthetic" });
      const result = attempt.catch((err) => err);
      await vi.advanceTimersByTimeAsync(1);
      expect(chatCompletionMock).toHaveBeenCalledOnce();
      runRead.mockResolvedValue({ status: "FAILED", handoffs: [] });
      await vi.advanceTimersByTimeAsync(2000);
      expect(await result).toMatchObject({ name: "HandoffInterrupt", runStatus: "FAILED" });
      expect(chatCompletionMock).toHaveBeenCalledOnce();
    } finally { vi.useRealTimers(); }
  });
});
