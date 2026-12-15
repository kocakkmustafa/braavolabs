/**
 * BRA-225 — the system-internal run-step accesses in the agent loop carry the run's tenant in the query itself
 * (defence in depth, rule #10):
 *  - the turn-checkpoint write (run_steps.transcript) is an `updateMany` bound to the tenant; a step of another tenant is
 *    never written (count 0 -> a warning, the swallow-the-error behaviour is unchanged),
 *  - the completed-step-name read for the handoff summary only sees the run's own tenant's steps.
 * Persistence is an in-memory fake that evaluates the `where` the code sends, including the run.pipeline.company.tenantId hop.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const envMock = vi.hoisted(() => ({
  LLM_PROVIDER: "api" as string | undefined,
  ANTHROPIC_API_KEY: "sk-ant-system-key" as string | undefined,
  CLAUDE_MODEL: "claude-sonnet-4-5-20250929",
  OFFLINE_MODE: false,
  NATIVE_TOOLUSE_PROVIDERS: undefined as string | undefined,
}));
vi.mock("../../../config/env", () => ({ env: envMock }));

const loggerMock = vi.hoisted(() => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: loggerMock }));

type Row = { id: string; runId: string; name: string; status: string; stepIndex: number; transcript: unknown; run: { pipeline: { company: { tenantId: string } } } };
const mk = (id: string, runId: string, name: string, status: string, tenantId: string): Row => ({
  id, runId, name, status, stepIndex: 0, transcript: null, run: { pipeline: { company: { tenantId } } },
});

const m = vi.hoisted(() => ({
  rows: [] as any[],
  updateManyWheres: [] as any[],
  findManyWheres: [] as any[],
  handoffUpdate: vi.fn(),
  handoffFindFirst: vi.fn(),
  runFindUnique: vi.fn(),
}));

function matches(row: any, where: any): boolean {
  return Object.entries(where ?? {}).every(([k, v]) => {
    if (v && typeof v === "object" && !(v instanceof Date)) {
      if ("in" in (v as object)) return ((v as any).in as unknown[]).includes(row[k]);
      return row[k] !== undefined && matches(row[k], v);
    }
    return row[k] === v;
  });
}

vi.mock("../../../lib/db", () => ({
  prisma: {
    steeringMessage: { findMany: async () => [], updateMany: async () => ({ count: 0 }) },
    userAIConfig: { findUnique: vi.fn(), upsert: vi.fn(), findMany: async () => [] },
    tenant: { findUnique: async () => ({ plan: "PRO" }) },
    activityLog: { create: async () => ({}) },
    run: {
      findUnique: (...a: unknown[]) => m.runFindUnique(...a),
      update: async () => ({}),
      findFirst: async () => ({ status: "RUNNING" }),
      updateMany: async () => ({ count: 1 }),
    },
    runStep: {
      create: async () => ({ id: "rs-1" }),
      update: async () => { throw new Error("the checkpoint write must be tenant-bound (updateMany)"); },
      updateMany: async (a: { where: unknown; data: any }) => {
        m.updateManyWheres.push(a.where);
        const hit = (m.rows as Row[]).filter((r) => matches(r, a.where));
        hit.forEach((r) => { r.transcript = a.data.transcript; });
        return { count: hit.length };
      },
      findMany: async (a: { where: unknown }) => {
        m.findManyWheres.push(a.where);
        return (m.rows as Row[]).filter((r) => matches(r, a.where)).map((r) => ({ name: r.name }));
      },
    },
    handoffLedger: { findFirst: (...a: unknown[]) => m.handoffFindFirst(...a), update: (...a: unknown[]) => m.handoffUpdate(...a) },
    toolCall: { createMany: async () => ({ count: 0 }), findMany: async () => [] },
  },
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../lib/telemetry", () => ({
  withSpan: async (_n: string, fn: () => unknown) => fn(),
  toolCallCounter: { add: vi.fn() },
  stepDurationHistogram: { record: vi.fn() },
}));
vi.mock("../../../lib/encryption", () => ({ decryptForTenant: vi.fn(), encryptForTenant: vi.fn(() => "encrypted") }));
vi.mock("../../../lib/ssrf", () => ({ assertSafeExternalUrl: async () => {}, SsrfError: class SsrfError extends Error {} }));
vi.mock("../registry", () => ({
  getTool: (name: string) =>
    name === "get_time"
      ? { name, description: "time", inputSchema: { type: "object", properties: {}, required: [] }, handler: async () => ({}) }
      : undefined,
}));
vi.mock("../tool-executor", () => ({ executeTool: async () => ({ status: "SUCCESS", output: { ok: true }, durationMs: 1 }) }));
vi.mock("../claude-local", () => ({ runLocalAgentLoop: vi.fn() }));
vi.mock("../../../services/trial-llm", () => ({
  tryConsumeTrialRun: async () => null, commitTrialRun: vi.fn(), refundTrialReservation: vi.fn(),
}));
const chatCompletionMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/ai-client", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/ai-client")>();
  return { ...actual, chatCompletion: (...a: unknown[]) => chatCompletionMock(...a) };
});

import { runProviderAgentLoop, HandoffInterrupt, type AgentGovContext } from "../claude";
import { type AIClientConfig } from "../../../services/ai-client";
import { resetProviderCircuits } from "../../../services/provider-chain";

const CFG: AIClientConfig = { provider: "GROQ", model: "llama-3.3-70b-versatile", apiKey: "gsk-test" };
const GOV: AgentGovContext = { tenantId: "tenant-1", companyId: "co-1", runId: "run-1", runStepId: "rs-1" };
const reply = (p: object) => ({ content: "", inputTokens: 10, outputTokens: 5, model: CFG.model, provider: "GROQ", stopReason: "stop", ...p });

beforeEach(() => {
  vi.clearAllMocks();
  resetProviderCircuits();
  m.rows = [];
  m.updateManyWheres.length = 0;
  m.findManyWheres.length = 0;
  m.runFindUnique.mockImplementation((args: any) => Promise.resolve(args?.select?.status ? { status: "RUNNING" } : {}));
  m.handoffFindFirst.mockResolvedValue(null);
  m.handoffUpdate.mockResolvedValue({});
  chatCompletionMock.mockResolvedValue(reply({ content: "done" }));
});

async function runLoop() {
  return runProviderAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: [], govContext: GOV }, { ...CFG });
}

describe("turn checkpoint write is bound to the run's tenant", () => {
  it("sends id + the run -> pipeline -> company -> tenantId hop in the where", async () => {
    m.rows = [mk("rs-1", "run-1", "a", "RUNNING", "tenant-1")];
    await runLoop();
    expect(m.updateManyWheres.length).toBeGreaterThan(0);
    for (const w of m.updateManyWheres) {
      expect(w).toMatchObject({ id: "rs-1", run: { pipeline: { company: { tenantId: "tenant-1" } } } });
    }
    expect((m.rows[0] as Row).transcript).not.toBeNull();
  });

  it("writes nothing for a step that belongs to another tenant, and warns (does not throw)", async () => {
    m.rows = [mk("rs-1", "run-1", "a", "RUNNING", "tenant-2")];
    const result = await runLoop();
    expect(result.finalContent).toBe("done");
    expect((m.rows[0] as Row).transcript).toBeNull();
    expect(loggerMock.warn).toHaveBeenCalled();
  });
});

describe("completed-step-name read (handoff summary freeze) is bound to the run's tenant", () => {
  async function freeze() {
    chatCompletionMock.mockResolvedValue(
      reply({ content: "Drafting.", toolCalls: [{ id: "c1", name: "get_time", argumentsJson: "{}" }], stopReason: "tool_calls" }),
    );
    let checks = 0;
    m.runFindUnique.mockImplementation((args: any) => {
      if (args?.select?.status) { checks += 1; return Promise.resolve({ status: checks >= 2 ? "PAUSED" : "RUNNING" }); }
      return Promise.resolve({});
    });
    m.handoffFindFirst.mockResolvedValueOnce(null).mockResolvedValue({ id: "hl-1", checkpoint: null });
    await expect(
      runProviderAgentLoop({ systemPrompt: "sys", userMessage: "go", toolNames: ["get_time"], govContext: GOV }, { ...CFG }),
    ).rejects.toBeInstanceOf(HandoffInterrupt);
    return m.handoffUpdate.mock.calls[0][0].data.contextSummary as string;
  }

  it("carries the tenant hop in the where", async () => {
    m.rows = [mk("rs-0", "run-1", "own-step", "COMPLETED", "tenant-1")];
    const summary = await freeze();
    expect(m.findManyWheres[0]).toMatchObject({ runId: "run-1", status: "COMPLETED", run: { pipeline: { company: { tenantId: "tenant-1" } } } });
    expect(summary).toContain("own-step");
  });

  it("does not read a completed step of another tenant", async () => {
    m.rows = [mk("rs-0", "run-1", "foreign-step", "COMPLETED", "tenant-2")];
    const summary = await freeze();
    expect(summary).not.toContain("foreign-step");
  });
});
