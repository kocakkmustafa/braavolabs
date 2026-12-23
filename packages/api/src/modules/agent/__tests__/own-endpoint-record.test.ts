/**
 * EK1-04: a run step on the tenant's own CUSTOM endpoint may be a paid call at a
 * price we do not know. No hold covers it, so each send leaves one row the
 * receipt view counts; budgets never read it.
 * Mocked: prisma, encryption, trial-llm, chatCompletion, executeTool. REAL: the loop, provider-chain.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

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
  tenantTx: (fn: (tx: unknown) => unknown) => fn({ activityLog: { create: (...a: unknown[]) => db.activityLogCreate(...a) } }),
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
import { type ChatCompletionResult } from "../../../services/ai-client";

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
const runWith = (extra: Partial<AgentGovContext>) =>
  runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"], tenantId: TENANT, govContext: { ...GOV, ...extra } });

const rows = () => db.activityLogCreate.mock.calls.map(c => (c[0] as { data: Record<string, unknown> }).data)
  .filter(d => d.action === "model.endpoint.call");
const go = () => runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [], tenantId: TENANT, govContext: GOV });
const answer = () => completion({ provider: "CUSTOM", model: "my-model", inputTokens: 40, outputTokens: 7 });
const custom = () => seedTenantRows([{ provider: "CUSTOM", model: "my-model", baseUrl: "https://llm.example.test/v1", isDefault: true }]);

afterEach(() => vi.unstubAllEnvs());

describe("own endpoint calls in a run", () => {
  it("records the send before it goes out, with no amount", async () => {
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    custom();
    let recordedAtSend = 0;
    chatCompletionMock.mockImplementation(async () => { recordedAtSend = rows().length; return answer(); });
    await go();
    expect(recordedAtSend).toBe(1);
    expect(rows()).toEqual([{ tenantId: TENANT, actor: "system", resource: "run", resourceId: "run-t7", action: "model.endpoint.call",
      details: { runStepId: "rs-1", provider: "CUSTOM", model: "my-model" } }]);
  });

  it("keeps the record of a send that failed", async () => {
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    custom();
    chatCompletionMock.mockRejectedValue(new Error("socket hang up"));
    await expect(go()).rejects.toThrow();
    expect(rows().length).toBeGreaterThan(0);
  });

  it("does not send when the record cannot be written", async () => {
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    custom();
    db.activityLogCreate.mockImplementation(async (a: { data: { action: string } }) => {
      if (a.data.action === "model.endpoint.call") throw new Error("db down");
      return {};
    });
    await expect(go()).rejects.toThrow();
    expect(chatCompletionMock).not.toHaveBeenCalled();
  });

  it("writes nothing while the receipt view is OFF, or for a machine that cannot charge", async () => {
    custom();
    chatCompletionMock.mockResolvedValue(answer());
    await go();
    vi.stubEnv("RUN_RECEIPT_USAGE", "true");
    seedTenantRows([{ provider: "OLLAMA", model: "llama3", baseUrl: "https://llm.example.test", isDefault: true }]);
    chatCompletionMock.mockResolvedValue(completion({ provider: "OLLAMA", model: "llama3" }));
    await go();
    expect(rows()).toEqual([]);
  });
});
