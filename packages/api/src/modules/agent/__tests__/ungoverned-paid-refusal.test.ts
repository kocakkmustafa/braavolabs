/**
 * BRA-227 PR-4a — A9: the UNGOVERNED loop (no govContext: onboarding, natural-language editor, bench) refuses a paid tool with an
 * explicit "paid tools do not run on this path" text, AFTER the tenant-scope refusal. Today a paid tool is only stopped here by
 * accident (companyId in its schema → scope refusal); a paid tool without companyId would simply run. The explicit refusal
 * is a defence layer: with the flag off nothing changes for a tool that has no paidExternalCall mark (a bare estimate alone is not
 * a paid tool while EXACT_ACTION_APPROVAL is off).
 */
import { afterEach, describe, it, expect, vi, beforeEach } from "vitest";

// ── Module mocks (declared before importing the SUT) ──

const envMock = vi.hoisted(() => ({
  LLM_PROVIDER: "api" as string | undefined,
  ANTHROPIC_API_KEY: ["sk", "ant", "system", "key"].join("-") as string | undefined,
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


vi.mock("../tool-executor", async (importOriginal) => ({ ...(await importOriginal<typeof import("../tool-executor")>()), executeTool: vi.fn() }));
vi.mock("../claude-local", () => ({ runLocalAgentLoop: vi.fn() }));
vi.mock("../../../services/trial-llm", () => ({
  tryConsumeTrialRun: vi.fn().mockResolvedValue(null),
  commitTrialRun: vi.fn(),
  refundTrialReservation: vi.fn(),
}));
const chatCompletionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/ai-client")>();
  return { ...actual, chatCompletion: (...a: unknown[]) => chatCompletionMock(...a) };
});

import { runAgentLoop } from "../claude";

const TENANT = "tenant-u";
const handler = vi.fn();
const mk = (name: string, meta: Record<string, unknown>, props: Record<string, unknown> = { q: { type: "string" } }) => ({
  name, description: "t", inputSchema: { type: "object", properties: props },
  meta: { requiresApproval: false, riskLevel: "medium", ...meta }, handler: (i: unknown) => handler(i),
});
const turn = (name: string) => ({
  content: "working", inputTokens: 10, outputTokens: 5, model: "deepseek-chat", provider: "DEEPSEEK", stopReason: "tool_calls",
  toolCalls: [{ id: "c1", name, argumentsJson: '{"q":"x"}' }],
});
const done = { content: "done", inputTokens: 10, outputTokens: 5, model: "deepseek-chat", provider: "DEEPSEEK", stopReason: "stop" };

async function callUngoverned(t: ReturnType<typeof mk>) {
  chatCompletionMock.mockReset();
  chatCompletionMock.mockResolvedValueOnce(turn(t.name)).mockResolvedValueOnce(done);
  const r = await runAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [t.name], tenantId: TENANT, extraTools: new Map([[t.name, t as never]]) });
  return r.turns[0].toolCalls[0] as { error?: string; output?: unknown };
}

beforeEach(() => {
  vi.clearAllMocks();
  envMock.ANTHROPIC_API_KEY = ["sk", "ant", "system", "key"].join("-");
  db.steeringFindMany.mockResolvedValue([]);
  db.steeringUpdateMany.mockResolvedValue({ count: 0 });
  db.activityLogCreate.mockResolvedValue({});
  db.aiConfigFindFirst.mockResolvedValue({ id: "cfg", tenantId: TENANT, provider: "DEEPSEEK", model: "deepseek-chat", encryptedApiKey: ["enc:sk", "ds"].join("-"), baseUrl: null, isDefault: true, fallbackOrder: null, allowSystemFallback: false, createdAt: new Date(2026, 0, 1) });
  db.aiConfigFindMany.mockResolvedValue([await_cfg()]);
  db.tenantFindUnique.mockResolvedValue({ plan: "FREE" });
  decryptMock.mockReturnValue(["sk", "ds"].join("-"));
  handler.mockResolvedValue({ ok: true });
});
afterEach(() => { vi.unstubAllEnvs(); });
function await_cfg() {
  return { id: "cfg", tenantId: TENANT, provider: "DEEPSEEK", model: "deepseek-chat", encryptedApiKey: ["enc:sk", "ds"].join("-"), baseUrl: null, isDefault: true, fallbackOrder: null, allowSystemFallback: false, createdAt: new Date(2026, 0, 1) };
}

describe("A9 · explicit refusal of a paid tool on the ungoverned path", () => {
  it("a paid tool WITHOUT companyId (scope refusal does not catch it) → explicit 'paid tool does not run on this path', handler not called", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    const r = await callUngoverned(mk("paid_u", { paidExternalCall: true, moneyTouching: true, estimateCostUsd: () => 0.2 }));
    expect(r.error).toMatch(/paid tool/i);
    expect(r.error).toMatch(/does not run on this path/i);
    expect(handler).not.toHaveBeenCalled();
  });
  it("also with the flag OFF for a tool that carries the paidExternalCall mark (the four real tools carry it)", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "");
    const r = await callUngoverned(mk("paid_u2", { paidExternalCall: true, moneyTouching: true }));
    expect(r.error).toMatch(/does not run on this path/i);
    expect(handler).not.toHaveBeenCalled();
  });
  it("the tenant-scope refusal still comes FIRST for a paid tool with companyId (its text is unchanged)", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    const r = await callUngoverned(mk("paid_u3", { paidExternalCall: true, estimateCostUsd: () => 0.2 }, { companyId: { type: "string" }, q: { type: "string" } }));
    expect(r.error).toMatch(/requires a tenant-scoped pipeline run \(companyId in input\)/);
    expect(handler).not.toHaveBeenCalled();
  });
  it("flag OFF, a tool with only an estimate (no paidExternalCall mark) behaves exactly as before: it runs", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "");
    const r = await callUngoverned(mk("est_only", { estimateCostUsd: () => 0.2 }));
    expect(r.error).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });
  it("a plain tool is untouched (flag on or off)", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    const r = await callUngoverned(mk("plain_u", {}));
    expect(r.error).toBeUndefined();
    expect(handler).toHaveBeenCalledTimes(1);
  });
});
