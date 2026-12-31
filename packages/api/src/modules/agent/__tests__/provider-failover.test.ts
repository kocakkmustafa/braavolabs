/**
 * E2/T7 — provider chain resolution + turn-boundary failover (D-009).
 *
 * KIRMIZI-YEŞİL evidence for D-009: the tests in the "D-009" block were
 * written FIRST against the pre-T7 code and FAIL there, documenting the
 * live cost bleed — a FREE tenant with no BYOK config runs a full
 * tool-use loop on the UNCOUNTED system Anthropic key because
 * getTenantAIConfig returns the system config before the trial path is
 * ever consulted (ai-client.ts system fallback beats claude.ts's trial
 * catch — plan A2). After the T7 chain re-ordering they pass:
 *   BYOK/local default → tenant-owned fallbackOrder rows only.
 *
 * Mocked: prisma, encryption, trial-llm, chatCompletion (no network).
 * REAL: provider-chain (chain building, classification, circuit breaker),
 * resolveModelForProvider, the unified loop itself.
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

import { runAgentLoop, type AgentGovContext } from "../claude";
import { ProviderExhaustedError, isHandoffTriggerEligible, runsOnOwnMachine } from "../../../services/provider-chain";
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

/** Every provider config chatCompletion was dialed with, in call order. */
function dialedConfigs(): AIClientConfig[] {
  return chatCompletionMock.mock.calls.map((c) => c[0] as AIClientConfig);
}

// ─────────────────────────────────────────────────────────────────────────
// D-009 — the chain re-ordering (KIRMIZI first: these fail pre-T7)
// ─────────────────────────────────────────────────────────────────────────

describe("D-009 — BYOK-less tenant must NEVER burn a shared wallet", () => {
  it("fails closed without tenant-owned config even when a trial mock is available", async () => {
    seedTenantRows([], "FREE"); // no BYOK rows
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: TRIAL_KEY },
      remainingBefore: 3,
      remainingAfter: 2,
    });
    await expect(
      runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"], tenantId: TENANT, govContext: GOV }),
    ).rejects.toThrow(/No AI provider configured/);

    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(commitTrialRunMock).not.toHaveBeenCalled();
    expect(refundTrialReservationMock).not.toHaveBeenCalled();
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });

  it("trial exhausted → explicit error, NOT a silent fall-through to the system key", async () => {
    seedTenantRows([], "FREE");
    tryConsumeTrialRunMock.mockResolvedValue(null); // counter spent / trial dormant

    await expect(
      runAgentLoop({
        systemPrompt: "sys",
        userMessage: "go",
        toolNames: [],
        tenantId: TENANT,
        govContext: GOV,
      }),
    ).rejects.toThrow(/No AI provider configured/);

    // The bleed: pre-T7 this ran a full loop on the system Anthropic key.
    expect(chatCompletionMock).not.toHaveBeenCalled();
    expect(commitTrialRunMock).not.toHaveBeenCalled();
  });

  it("does not reserve, commit, or refund a trial slot when no tenant provider exists", async () => {
    seedTenantRows([], "FREE");
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: TRIAL_KEY },
      remainingBefore: 1,
      remainingAfter: 0,
    });
    await expect(
      runAgentLoop({
        systemPrompt: "sys",
        userMessage: "go",
        toolNames: [],
        tenantId: TENANT,
        govContext: GOV,
      }),
    ).rejects.toThrow(/No AI provider configured/);

    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(commitTrialRunMock).not.toHaveBeenCalled();
    expect(refundTrialReservationMock).not.toHaveBeenCalled();
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });

  it("BYOK-less paid tenant also fails closed instead of using the system key", async () => {
    seedTenantRows([], "PRO");
    chatCompletionMock.mockResolvedValue(
      completion({ content: "paid", provider: "ANTHROPIC", model: "claude-sonnet-4-5-20250929" }),
    );

    await expect(
      runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [], tenantId: TENANT, govContext: GOV }),
    ).rejects.toThrow(/No AI provider configured/);

    expect(chatCompletionMock).not.toHaveBeenCalled();
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(commitTrialRunMock).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────
// D-009 second leg — loop errors must surface (the un-awaited `return`
// inside try{} used to bypass the catch, so no failover ever happened)
// ─────────────────────────────────────────────────────────────────────────

describe("D-009 — loop errors surface and are handled (await fix)", () => {
  it("a FATAL provider error on a single-link chain rejects cleanly and never re-routes to the system key", async () => {
    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-deepseek", isDefault: true },
    ]);
    chatCompletionMock.mockRejectedValue(
      new Error("DEEPSEEK API error 400: invalid request body"),
    );

    await expect(
      runAgentLoop({
        systemPrompt: "sys",
        userMessage: "go",
        toolNames: [],
        tenantId: TENANT,
        govContext: GOV,
      }),
    ).rejects.toThrow(/DEEPSEEK API error 400/);

    // Exactly one provider dialed — no silent retry on another wallet.
    expect(dialedConfigs()).toHaveLength(1);
    expect(dialedConfigs()[0]!.provider).toBe("DEEPSEEK");
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Turn-boundary failover (plan §2.2 Karar B — K2 evidence, mocked wire)
// ─────────────────────────────────────────────────────────────────────────

describe("turn-boundary failover — canonical transcript moves to the next link", () => {
  it("provider A dies with retry-exhausted 429s → provider B takes over MID-RUN with the full transcript", async () => {
    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true },
      {
        provider: "GROQ",
        model: "llama-3.3-70b-versatile",
        apiKey: "gsk-fb",
        fallbackOrder: 1,
      },
    ]);
    // Turn 1 on DEEPSEEK succeeds WITH a tool call; turn 2 on DEEPSEEK dies
    // with a (transport-retry-exhausted) 429; GROQ finishes the run.
    let deepseekCalls = 0;
    chatCompletionMock.mockImplementation(async (cfg: AIClientConfig) => {
      if (cfg.provider === "DEEPSEEK") {
        deepseekCalls++;
        if (deepseekCalls === 1) {
          return completion({
            content: "checking",
            provider: "DEEPSEEK",
            model: "deepseek-chat",
            toolCalls: [{ id: "c1", name: "get_time", argumentsJson: '{"timezone":"UTC"}' }],
            stopReason: "tool_calls",
          });
        }
        throw new Error("DEEPSEEK API error 429: rate limited");
      }
      return completion({ content: "groq finished it", provider: "GROQ" });
    });
    executeToolMock.mockResolvedValue({ status: "SUCCESS", output: { time: "14:00" }, durationMs: 2 });

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "what time is it?",
      model: "deepseek-chat",
      toolNames: ["get_time"],
      tenantId: TENANT,
      govContext: GOV,
    });

    // Run COMPLETED on the fallback link.
    expect(result.finalContent).toBe("groq finished it");
    expect(result.provider).toBe("GROQ");
    expect(result.servedBy).toBe("byok-fallback");
    // The chosen model did the first turn, so it is not one nobody lists.
    expect(result).not.toHaveProperty("unknownModel");

    // The canonical transcript travelled: GROQ received the SAME turn-2
    // transcript DEEPSEEK died on — assistant tool call + tool result intact.
    const groqCall = chatCompletionMock.mock.calls.find(
      (c) => (c[0] as AIClientConfig).provider === "GROQ",
    )!;
    expect(groqCall[2]).toEqual([
      { role: "user", content: "what time is it?" },
      {
        role: "assistant",
        content: "checking",
        toolCalls: [{ id: "c1", name: "get_time", argumentsJson: '{"timezone":"UTC"}' }],
      },
      { role: "tool", toolCallId: "c1", content: JSON.stringify({ time: "14:00" }) },
    ]);
    // Model hierarchy re-resolved against the NEW provider (tenant row model).
    expect((groqCall[0] as AIClientConfig).model).toBe("llama-3.3-70b-versatile");

    // Live visibility: PROVIDER_FAILOVER on the run stream (SSE)…
    expect(publishRunEventMock).toHaveBeenCalledWith(
      GOV.runId,
      expect.objectContaining({
        type: "PROVIDER_FAILOVER",
        from: "DEEPSEEK",
        to: "GROQ",
        stepId: GOV.runStepId,
        reason: expect.stringContaining("429"),
      }),
    );
    // …and the DURABLE audit copy in activity_log (run events are Redis-only).
    expect(db.activityLogCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        tenantId: TENANT,
        actor: "system",
        action: "run.provider_failover",
        resource: "run",
        resourceId: GOV.runId,
        details: expect.objectContaining({ from: "DEEPSEEK", to: "GROQ" }),
      }),
    });
  });

  it("FATAL (400) never advances the chain — the fallback link is not dialed on the failing wallet's error", async () => {
    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true },
      { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-fb", fallbackOrder: 1 },
    ]);
    chatCompletionMock.mockRejectedValue(new Error("DEEPSEEK API error 400: invalid request"));

    await expect(
      runAgentLoop({
        systemPrompt: "sys",
        userMessage: "go",
        toolNames: [],
        tenantId: TENANT,
        govContext: GOV,
      }),
    ).rejects.toThrow(/400/);

    expect(dialedConfigs().map((c) => c.provider)).toEqual(["DEEPSEEK"]);
    expect(publishRunEventMock).not.toHaveBeenCalledWith(
      GOV.runId,
      expect.objectContaining({ type: "PROVIDER_FAILOVER" }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Privacy rule (plan §2.2 — binding): only the tenant's OWN providers
// ─────────────────────────────────────────────────────────────────────────

describe("privacy rule — historical fallback flags cannot add shared-wallet links", () => {
  it("allowSystemFallback=false → chain exhaustion is an ERROR; the system key is NEVER dialed", async () => {
    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true },
      // No fallbackOrder rows, opt-in false (default).
    ]);
    chatCompletionMock.mockRejectedValue(new Error("DEEPSEEK API error 401: invalid api key"));

    await expect(
      runAgentLoop({
        systemPrompt: "sys",
        userMessage: "go",
        toolNames: [],
        tenantId: TENANT,
        govContext: GOV,
      }),
    ).rejects.toThrow(/401/);

    expect(dialedConfigs().map((c) => c.provider)).toEqual(["DEEPSEEK"]);
    expect(dialedConfigs().every((c) => c.apiKey !== SYSTEM_KEY)).toBe(true);
  });

  // E3/T3 — B3: the loop wraps a FAILOVER-class chain exhaustion in the
  // ProviderExhaustedError marker so the executor can open an AUTOMATIC handoff.
  // The message still mirrors the cause (401) — every `.toThrow(/401/)`
  // consumer above keeps passing.
  it("chain exhaustion on a FAILOVER error throws the ProviderExhaustedError marker (FAILOVER, status 401)", async () => {
    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true },
    ]);
    chatCompletionMock.mockRejectedValue(new Error("DEEPSEEK API error 401: invalid api key"));

    const thrown = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      tenantId: TENANT,
      govContext: GOV,
    }).catch((e) => e);

    expect(thrown).toBeInstanceOf(ProviderExhaustedError);
    expect(thrown.classification).toBe("FAILOVER");
    expect(thrown.status).toBe(401);
    expect(thrown.provider).toBe("DEEPSEEK");
    expect(thrown.message).toMatch(/401/);
  });

  // B3: a FATAL (request-shape) error is thrown RAW — never the marker, so it
  // can never open a handoff (the same doomed request would die anywhere).
  it("a FATAL error is thrown raw (NOT the ProviderExhaustedError marker)", async () => {
    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true },
    ]);
    chatCompletionMock.mockRejectedValue(new Error("DEEPSEEK API error 400: bad request"));

    const thrown = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      tenantId: TENANT,
      govContext: GOV,
    }).catch((e) => e);

    expect(thrown).not.toBeInstanceOf(ProviderExhaustedError);
    expect(thrown.message).toMatch(/400/);
  });

  it("allowSystemFallback=true still stops after the tenant-owned chain dies", async () => {
    seedTenantRows(
      [
        {
          provider: "DEEPSEEK",
          model: "deepseek-chat",
          apiKey: "sk-ds",
          isDefault: true,
          allowSystemFallback: true,
        },
      ],
      "PRO",
    );
    chatCompletionMock.mockImplementation(async (cfg: AIClientConfig) => {
      if (cfg.provider === "DEEPSEEK") throw new Error("DEEPSEEK API error 401: invalid api key");
      return completion({ content: "system served", provider: "ANTHROPIC", model: "claude-sonnet-4-5-20250929" });
    });

    await expect(
      runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [], tenantId: TENANT, govContext: GOV }),
    ).rejects.toThrow(/401/);

    expect(dialedConfigs().map((c) => c.provider)).toEqual(["DEEPSEEK"]);
    expect(dialedConfigs().every((c) => c.apiKey !== SYSTEM_KEY)).toBe(true);
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
  });

  it("does not append a trial/system tail or touch trial accounting after BYOK failure", async () => {
    seedTenantRows(
      [
        {
          provider: "DEEPSEEK",
          model: "deepseek-chat",
          apiKey: "sk-ds",
          isDefault: true,
          allowSystemFallback: true,
        },
      ],
      "FREE",
    );
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: TRIAL_KEY },
      remainingBefore: 2,
      remainingAfter: 1,
    });
    chatCompletionMock.mockImplementation(async (cfg: AIClientConfig) => {
      if (cfg.provider === "ANTHROPIC") {
        return completion({ content: "system rescued", provider: "ANTHROPIC", model: "claude-sonnet-4-5-20250929" });
      }
      throw new Error(`${cfg.provider} API error 401: invalid api key`);
    });

    await expect(
      runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [], tenantId: TENANT, govContext: GOV }),
    ).rejects.toThrow(/401/);

    expect(dialedConfigs().map((c) => c.provider)).toEqual(["DEEPSEEK"]);
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(commitTrialRunMock).not.toHaveBeenCalled();
    expect(refundTrialReservationMock).not.toHaveBeenCalled();
  });

  it("a healthy BYOK head ignores historical fallback flags without touching trial accounting", async () => {
    seedTenantRows(
      [
        {
          provider: "DEEPSEEK",
          model: "deepseek-chat",
          apiKey: "sk-ds",
          isDefault: true,
          allowSystemFallback: true,
        },
      ],
      "FREE",
    );
    tryConsumeTrialRunMock.mockResolvedValue({
      config: { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: TRIAL_KEY },
      remainingBefore: 2,
      remainingAfter: 1,
    });
    chatCompletionMock.mockResolvedValue(completion({ content: "byok answered", provider: "DEEPSEEK", model: "deepseek-chat" }));

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      toolNames: [],
      tenantId: TENANT,
      govContext: GOV,
    });

    // BYOK served the whole run on the first try — trial was never dialed.
    expect(dialedConfigs().map((c) => c.provider)).toEqual(["DEEPSEEK"]);
    expect(result.servedBy).toBe("byok-default");
    expect(commitTrialRunMock).not.toHaveBeenCalled();
    expect(tryConsumeTrialRunMock).not.toHaveBeenCalled();
    expect(refundTrialReservationMock).not.toHaveBeenCalled();
  });
});

// ─────────────────────────────────────────────────────────────────────────
// Circuit breaker integration — pre-flight route-around
// ─────────────────────────────────────────────────────────────────────────

describe("circuit breaker — a tripped head link is routed around before the first dial", () => {
  it("3 prior failures on the default provider send the run straight to the healthy fallback", async () => {
    const { recordProviderFailure } = await import("../../../services/provider-chain");
    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true },
      { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-fb", fallbackOrder: 1 },
    ]);
    for (let i = 0; i < 3; i++) recordProviderFailure(TENANT, "DEEPSEEK");
    chatCompletionMock.mockResolvedValue(completion({ content: "healthy link" }));

    const result = await runAgentLoop({
      systemPrompt: "sys",
      userMessage: "go",
      model: "deepseek-chat",
      toolNames: [],
      tenantId: TENANT,
      govContext: GOV,
    });

    // DEEPSEEK was never dialed — the breaker re-routed pre-flight.
    expect(dialedConfigs().map((c) => c.provider)).toEqual(["GROQ"]);
    expect(result.servedBy).toBe("byok-fallback");
    // The chosen model answered nothing and GROQ does not list it: the run says so.
    expect(result.unknownModel).toBe("deepseek-chat");
    expect(publishRunEventMock).toHaveBeenCalledWith(
      GOV.runId,
      expect.objectContaining({
        type: "PROVIDER_FAILOVER",
        from: "DEEPSEEK",
        to: "GROQ",
        reason: expect.stringContaining("circuit breaker"),
      }),
    );
  });
});

// ─────────────────────────────────────────────────────────────────────────
// SEC-BRA-04 — LOCAL default must never silently fall over to a cloud link
// ─────────────────────────────────────────────────────────────────────────

describe("SEC-BRA-04 — local provider down → explicit error, zero cloud calls", () => {
  const CLOUD = new Set(["DEEPSEEK", "GROQ", "OPENAI", "ANTHROPIC", "GOOGLE"]);

  async function runWithLocalDown(err: Error) {
    seedTenantRows([
      { provider: "OLLAMA", model: "gemma3:4b", apiKey: null, isDefault: true },
      { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-fb", fallbackOrder: 1 },
    ]);
    chatCompletionMock.mockImplementation(async (cfg: AIClientConfig) => {
      if (cfg.provider === "OLLAMA") throw err;
      return completion({ content: "cloud answered", provider: cfg.provider });
    });
    await expect(
      runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [], tenantId: TENANT, govContext: GOV }),
    ).rejects.toThrow(/Yerel sağlayıcı erişilemez/);
    const cloudCalls = dialedConfigs().filter((c) => CLOUD.has(c.provider));
    expect(cloudCalls).toHaveLength(0);
    expect(dialedConfigs().every((c) => c.provider === "OLLAMA")).toBe(true);
  }

  it("ECONNREFUSED → explicit local error; cloud client dial count = 0", async () => {
    await runWithLocalDown(
      new Error("OLLAMA endpoint is unreachable from the Braavolabs API server. Verify the endpoint is running."),
    );
  });

  it("timeout → explicit local error; cloud client dial count = 0", async () => {
    await runWithLocalDown(new Error("OLLAMA timeout after 240s. Local model may need to load."));
  });

  it("chain builder drops cloud fallbackOrder links under a local default but keeps cloud→cloud chains", async () => {
    const chain = await import("../../../services/provider-chain");
    seedTenantRows([
      { provider: "OLLAMA", model: "gemma3:4b", apiKey: null, isDefault: true },
      { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-fb", fallbackOrder: 1 },
    ]);
    expect((await chain.buildTenantProviderChain(TENANT)).map((l) => l.provider)).toEqual(["OLLAMA"]);

    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true },
      { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-fb", fallbackOrder: 1 },
    ]);
    expect((await chain.buildTenantProviderChain(TENANT)).map((l) => l.provider)).toEqual(["DEEPSEEK", "GROQ"]);
  });

  it("cloud→local chain (DEEPSEEK 401, OLLAMA down) keeps ProviderExhaustedError, no 'not sent to cloud' message", async () => {
    seedTenantRows([
      { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true },
      { provider: "OLLAMA", model: "gemma3:4b", apiKey: null, fallbackOrder: 1 },
    ]);
    chatCompletionMock.mockImplementation(async (cfg: AIClientConfig) => {
      if (cfg.provider === "DEEPSEEK") throw new Error("DEEPSEEK API error 401: bad key");
      throw new Error("OLLAMA endpoint is unreachable from the Braavolabs API server.");
    });
    const err = await runAgentLoop({
      systemPrompt: "sys", userMessage: "go", toolNames: [], tenantId: TENANT, govContext: GOV,
    }).catch((e) => e);
    expect(err).toBeInstanceOf(ProviderExhaustedError);
    expect(String(err.message)).not.toMatch(/bulut sağlayıcıya otomatik/);
  });

  it.each([
    ["401 on local default", () => new ProviderHttpError("OLLAMA", "gemma3:4b", 401), /Yerel sağlayıcı hatası \(OLLAMA, FAILOVER, durum 401\)/, 1, false],
    ["503 TRANSIENT with real status", () => new ProviderHttpError("OLLAMA", "gemma3:4b", 503), /Yerel sağlayıcı erişilemez/, 1, false],
    ["529 TRANSIENT with real status", () => new ProviderHttpError("OLLAMA", "gemma3:4b", 529), /Yerel sağlayıcı erişilemez/, 1, false],
    ["local→local chain end", () => new Error("OLLAMA endpoint is unreachable"), /Yerel sağlayıcı erişilemez/, 2, true],
  ])("%s → plain Error, not handoff-eligible", async (_n, mk, re, dials, twoLocal) => {
    seedTenantRows([
      { provider: "OLLAMA", model: "gemma3:4b", apiKey: null, isDefault: true },
      ...(twoLocal ? [{ provider: "LMSTUDIO", model: "m", apiKey: null, fallbackOrder: 1 }] : []),
    ]);
    chatCompletionMock.mockImplementation(async () => { throw mk(); });
    const err = await runAgentLoop({
      systemPrompt: "sys", userMessage: "go", toolNames: [], tenantId: TENANT, govContext: GOV,
    }).catch((e) => e);
    expect(err).not.toBeInstanceOf(ProviderExhaustedError);
    expect(isHandoffTriggerEligible(err)).toBe(false);
    expect(String(err.message)).toMatch(re);
    expect(dialedConfigs()).toHaveLength(dials);
  });
});

// The switch itself is tested on a real ledger: __tests__/db/mal-05-local-at-limit.db.test.ts.
describe("MAL-05: which link runs on the customer's own machine", () => {
  const own = (provider: string, model = "qwen3:8b", baseUrl?: string) => runsOnOwnMachine({ provider: provider as never, model, baseUrl });

  it.each([undefined, " ", "http://localhost:11434/v1", "http://192.168.1.4:1234/v1", "https://models.customer.example/v1", "https://not-ollama.com/v1"])(
    "Ollama and LM Studio at %s", (url) => {
      expect([own("OLLAMA", "qwen3:8b", url), own("LMSTUDIO", "qwen3:8b", url)]).toEqual([true, true]);
    });

  it.each(["CUSTOM", "OPENAI", "ANTHROPIC", "GROQ", "OPENROUTER"])("never %s, also at a private address", (provider) => {
    expect([own(provider), own(provider, "qwen3:8b", "http://localhost:8000/v1")]).toEqual([false, false]);
  });

  it.each(["gpt-oss:120b-cloud", "qwen3-coder:480b-Cloud", "kimi:cloud"])("not a model that Ollama runs in its cloud: %s", (model) => {
    expect(own("OLLAMA", model)).toBe(false);
  });

  it.each(["https://ollama.com/v1", "https://API.OLLAMA.com./v1", "https://api.openai.com/v1", "https://openrouter.ai/api/v1", "https://api.groq.com/openai/v1",
    "https://api.anthropic.com/v1", "https://generativelanguage.googleapis.com/v1beta/openai", "no address"])("not a paid or unreadable address: %s", (url) => {
    expect([own("OLLAMA", "qwen3:8b", url), own("LMSTUDIO", "qwen3:8b", url)]).toEqual([false, false]);
  });
});
