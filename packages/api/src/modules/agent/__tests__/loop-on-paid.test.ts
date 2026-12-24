/**
 * BRA-335 PR-1 (M1): the loop reports every PAID amount to the executor through `govContext.onPaid(deltaUsd)`: after each paid LLM turn
 * (before its tools run) and at each paid tool charge. Notification only: a callback that throws never breaks the loop; a delta that is
 * not a finite number >= 0 counts as 0 (and a warning is logged), so a negative delta never reduces a total.
 * Mocked: prisma, encryption, trial-llm, chatCompletion, executeTool. REAL: the loop, provider-chain, cost pricing.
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

// MOB-04: the marker of a server loop goes to this fake, never to a Redis of the machine.
const markers = vi.hoisted(() => new Map<string, string>());
vi.mock("../../../lib/redis", () => ({ redis: {
  status: "ready",
  set: async (k: string, v: string) => { markers.set(k, v); return "OK"; },
  del: async (k: string) => Number(markers.delete(k)),
  mget: async (ks: string[]) => ks.map(k => markers.get(k) ?? null),
} }));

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

import { executionHost } from "../../run/execution-host";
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
const runWith = (extra: Partial<AgentGovContext>) =>
  runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"], tenantId: TENANT, govContext: { ...GOV, ...extra } });

describe("M1 onPaid: every paid turn and every paid tool charge is reported, before the tools run", () => {
  beforeEach(() => {
    seedTenantRows([{ provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true }]);
  });

  it("three paid turns, then the chain is exhausted: three notifications whose sum is exactly the three turns' price, each BEFORE that turn's tool ran", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const oneTurn = (await run()).totalCostUsd;
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(toolTurn("c2")).mockResolvedValueOnce(toolTurn("c3")).mockRejectedValue(hit5xx());
    const order: string[] = [];
    const deltas: number[] = [];
    executeToolMock.mockImplementation(async () => { order.push("tool"); return { status: "SUCCESS", output: { ok: true }, durationMs: 2 }; });
    const err = await runWith({ onPaid: (d: number) => { order.push("paid"); deltas.push(d); } }).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(Error);
    expect(deltas).toHaveLength(3);
    for (const d of deltas) expect(d).toBeCloseTo(oneTurn, 12);
    expect(deltas.reduce((a, b) => a + b, 0)).toBeCloseTo((err as { costSoFarUsd: number }).costSoFarUsd, 12);
    expect(order).toEqual(["paid", "tool", "paid", "tool", "paid", "tool"]);
  });

  it("a paid TOOL charge is reported as well (its amount, once)", async () => {
    chatCompletionMock.mockResolvedValueOnce(finalTurn());
    const oneTurn = (await run()).totalCostUsd;
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    executeToolMock.mockImplementation(async (_n: string, _i: unknown, ctx: { spend?: { charge: (usd: number) => unknown } }) => {
      ctx.spend?.charge(0.25);
      return { status: "COMPLETED", output: { ok: true }, durationMs: 2 };
    });
    const deltas: number[] = [];
    const res = await runWith({ spendBudget: { limitMicros: 5_000_000, seedMicros: 0 }, onPaid: (d: number) => { deltas.push(d); } });
    expect(deltas.reduce((a, b) => a + b, 0)).toBeCloseTo(res.totalCostUsd, 12);
    expect(deltas.some((d) => Math.abs(d - 0.25) < 1e-12)).toBe(true);
    expect(res.totalCostUsd).toBeCloseTo(2 * oneTurn + 0.25, 12);
  });

  it("no callback (the historical caller): the result is exactly what it was", async () => {
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    const a = await run();
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    const b = await runWith({ onPaid: () => undefined });
    expect(b.totalCostUsd).toBe(a.totalCostUsd);
    expect(b.turns.length).toBe(a.turns.length);
    expect(b.finalContent).toBe(a.finalContent);
  });

  it("a callback that THROWS never breaks the loop: same result, the throw is logged", async () => {
    const { logger } = await import("../../../lib/logger");
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    const ref = await run();
    chatCompletionMock.mockReset();
    chatCompletionMock.mockResolvedValueOnce(toolTurn("c1")).mockResolvedValueOnce(finalTurn());
    (logger.warn as ReturnType<typeof vi.fn>).mockClear();
    const res = await runWith({ onPaid: () => { throw new Error("executor bug"); } });
    expect(res.totalCostUsd).toBe(ref.totalCostUsd);
    expect(res.finalContent).toBe(ref.finalContent);
    expect(JSON.stringify((logger.warn as ReturnType<typeof vi.fn>).mock.calls)).toContain("onPaid");
  });
});

describe("M1 notifyPaidDelta: the delta that reaches the callback is finite and >= 0", () => {
  it("NaN, Infinity, negative, non-number -> 0 and a warning; a normal delta passes unchanged; a throwing callback is swallowed", async () => {
    const { notifyPaidDelta } = await import("../claude");
    const { logger } = await import("../../../lib/logger");
    const got: number[] = [];
    const cb = (d: number) => { got.push(d); };
    (logger.warn as ReturnType<typeof vi.fn>).mockClear();
    for (const bad of [Number.NaN, Infinity, -Infinity, -0.5, "0.3" as unknown as number, undefined as unknown as number]) notifyPaidDelta(cb, bad, { runStepId: "rs-1" });
    expect(got).toEqual([0, 0, 0, 0, 0, 0]);
    expect((logger.warn as ReturnType<typeof vi.fn>).mock.calls.length).toBe(6);
    notifyPaidDelta(cb, 0.125, { runStepId: "rs-1" });
    expect(got[got.length - 1]).toBe(0.125);
    expect(() => notifyPaidDelta(() => { throw new Error("boom"); }, 0.1, { runStepId: "rs-1" })).not.toThrow();
    expect(() => notifyPaidDelta(undefined, 0.1, { runStepId: "rs-1" })).not.toThrow();
  });
});

it.each([false, true])("MOB-04 only exposes the live server loop (failure=%s)", async failure => {
  vi.stubEnv("RUN_EXECUTION_HOST", "true");
  const startedAt = new Date();
  const snapshot = { id: GOV.runId, status: "RUNNING", steps: [{ id: GOV.runStepId, status: "RUNNING", startedAt }] };
  const read = async () => (await executionHost(TENANT, snapshot)).executionHost;
  const seen: unknown[] = [];
  try {
    seedTenantRows([{ provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true }]);
    chatCompletionMock.mockReset().mockImplementation(async () => {
      seen.push(await read());
      if (failure) throw hit5xx();
      return finalTurn();
    });
    expect(await read()).toBe("unknown");
    const result = runWith({ claimStartedAt: startedAt });
    if (failure) await expect(result).rejects.toThrow();
    else await result;
    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set(["server"]));
    expect(await read()).toBe("unknown");
  } finally {
    vi.unstubAllEnvs();
  }
});

it("MOB-04 never reports a rejected resume claim as executing", async () => {
  vi.stubEnv("RUN_EXECUTION_HOST", "true");
  const startedAt = new Date();
  const snapshot = { id: GOV.runId, status: "RUNNING", steps: [{ id: GOV.runStepId, status: "RUNNING", startedAt }] };
  const seen: unknown[] = [];
  try {
    seedTenantRows([{ provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "sk-ds", isDefault: true }]);
    await expect(runWith({ claimStartedAt: startedAt, assertResumeClaim: async () => {
      seen.push((await executionHost(TENANT, snapshot)).executionHost);
      throw new Error("claim lost");
    } })).rejects.toThrow("claim lost");
    expect(seen).toEqual(["unknown"]);
    expect(chatCompletionMock).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
  }
});
