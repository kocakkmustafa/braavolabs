/**
 * BRA-226 kanıtı (davranış DEĞİŞMEZ): sıralı yolda onay bekleyen bir araç çağrısının sonu.
 *
 * Zincir: executeTool PENDING_APPROVAL döner → claude.ts bunu araç hatası metni yapar, adım sürer → executeStep adımı
 * koşulsuz COMPLETED yazar → onay sonrası koşu yeniden kuyruğa girince planResume yalnız COMPLETED adımları atlar.
 * Sonuç: adım atlanır, onaylanan çağrı hiç çalışmaz (döngü değil, "onay etkisiz"). Bu dosya zincirin executeStep +
 * planResume halkalarını pinler; executeTool halkası tool-executor-sequential-approval-loop.test.ts'dedir.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

const runFindUnique = vi.hoisted(() => vi.fn());
const runStepCreate = vi.hoisted(() => vi.fn());
const runStepUpdate = vi.hoisted(() => vi.fn());
const handoffFindFirst = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findUnique: (...a: unknown[]) => runFindUnique(...a) },
    runStep: { findFirst: async () => null, create: (...a: unknown[]) => runStepCreate(...a), update: (...a: unknown[]) => runStepUpdate(...a) },
    handoffLedger: { findFirst: (...a: unknown[]) => handoffFindFirst(...a), update: vi.fn(() => Promise.resolve({})) },
    toolCall: { createMany: vi.fn(), findMany: vi.fn(() => Promise.resolve([])) },
  },
}));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../lib/telemetry", () => ({
  withSpan: async (_n: string, fn: () => unknown) => fn(),
  toolCallCounter: { add: vi.fn() },
  stepDurationHistogram: { record: vi.fn() },
}));
const runAgentLoopMock = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../agent/claude")>();
  return { ...actual, runAgentLoop: (...a: unknown[]) => runAgentLoopMock(...a) };
});
vi.mock("../../run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

import { executeStep, planResume } from "../executor";

const AGENT = {
  id: "agent-1", name: "Buyer", role: "buyer", systemPrompt: "sys",
  tools: ["paid_x"], model: null, maxTokens: null, autonomy: "AUTONOMOUS",
};
const RUN = { id: "run-1", budgetUsd: 1, pipeline: { company: { id: "co-1", name: "Acme", tenantId: "tenant-1", agents: [AGENT] } } };
const STEP_DEF = { name: "buy", agentRole: "buyer", order: 0 };

beforeEach(() => {
  vi.clearAllMocks();
  runFindUnique.mockResolvedValue(RUN);
  runStepCreate.mockResolvedValue({ id: "rs-1", startedAt: new Date() });
  runStepUpdate.mockResolvedValue({});
  handoffFindFirst.mockResolvedValue(null);
});

describe("sıralı adım: araç onay beklerken adımın sonu", () => {
  it("adım COMPLETED yazılır (onay bekleyen çağrı adımı tamamlanmış sayar) ve onay sonrası koşuda ATLANIR", async () => {
    runAgentLoopMock.mockResolvedValue({
      finalContent: "The purchase is waiting for approval.",
      turns: [{ toolCalls: [{
        id: "c1", name: "paid_x", input: { q: "a" }, output: null, durationMs: 3,
        error: "Action paused — waiting for spend approval (approval id appr-1)",
      }] }],
      totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 1,
    });

    const r = await executeStep("run-1", STEP_DEF, 0, {});
    expect(r.status).toBe("COMPLETED");
    expect(runStepUpdate.mock.calls.some((c) => c[0]?.data?.status === "COMPLETED")).toBe(true);

    // Onay verildi, koşu yeniden kuyruğa girdi: runner'ın okuduğu COMPLETED satırı bu adım.
    const resume = planResume([{ stepIndex: 0, costUsd: 0.1 }]);
    expect(resume.skip.has(0)).toBe(true);
    // Adım atlandığı için araç çağrısı (onaylanan harcama) ikinci kez denenmez; model de yeniden çağrılmaz.
    expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
  });
});
