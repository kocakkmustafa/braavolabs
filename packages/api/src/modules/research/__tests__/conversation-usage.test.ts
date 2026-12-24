/**
 * EK1-04 b: conversation call recording in the cascade runner and the pure
 * conversation total. One row per provider attempt, closed once.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../config/env", () => ({ env: {} }));
vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
const listLinksMock = vi.hoisted(() => vi.fn());
vi.mock("../../../services/provider-chain", () => ({
  listTenantProviderLinks: (...a: unknown[]) => listLinksMock(...a),
  isCloudBlockedByLocalDefault: async () => false,
  LOCAL_DEFAULT_CLOUD_BLOCKED_MESSAGE: "blocked",
}));
const runAgentLoopMock = vi.hoisted(() => vi.fn());
vi.mock("../../agent/claude", () => ({
  runAgentLoop: (...a: unknown[]) => runAgentLoopMock(...a),
}));

import { runTenantCascade, runTenantSelectedCascade, type CascadeCallRecorder } from "../cascade.service";
import { matchConversationCalls } from "../conversation-usage";

const link = (provider: string, model: string) => ({ provider, source: "byok-fallback" as const, config: { provider, model, apiKey: "k" } });
const result = (content: string, model?: string, provider?: string) => ({
  finalContent: content, turns: [{ stopReason: "end_turn" }], totalInputTokens: 120, totalOutputTokens: 30,
  totalCostUsd: 0.001, totalToolCalls: 0, ...(model ? { model, provider } : {}),
});
const CLEAN = "The capital of Australia is Canberra, a purpose-built compromise between Sydney and Melbourne.";

function recorder() {
  const log: string[] = [];
  let n = 0;
  const rec: CascadeCallRecorder = {
    open: vi.fn(async (provider: string, model: string) => { const id = `c${++n}`; log.push(`open ${id} ${provider} ${model}`); return id; }),
    settle: vi.fn(async (id: string, u: { model: string; inputTokens: number; outputTokens: number }) => {
      log.push(`settle ${id} ${u.model} ${u.inputTokens}/${u.outputTokens}`);
    }),
    failed: vi.fn(async (id: string, err: unknown) => { log.push(`failed ${id} ${(err as Error).message}`); }),
  };
  return { rec, log };
}

beforeEach(() => vi.clearAllMocks());

describe("cascade call recording", () => {
  it("names the company of the question in every attempt (global Stop)", async () => {
    listLinksMock.mockResolvedValue([link("GROQ", "llama-3.1-8b-instant"), link("ANTHROPIC", "claude-opus-4-1")]);
    runAgentLoopMock.mockResolvedValueOnce(result("I don't know.")).mockResolvedValueOnce(result(CLEAN));
    await runTenantCascade("t1", "q", { companyId: "co-1" });
    expect(runAgentLoopMock.mock.calls.map(([c]) => c.companyId)).toEqual(["co-1", "co-1"]);
  });

  it("records each attempt once, including escalations, opened before the send", async () => {
    listLinksMock.mockResolvedValue([link("GROQ", "llama-3.1-8b-instant"), link("ANTHROPIC", "claude-opus-4-1")]);
    const { rec, log } = recorder();
    runAgentLoopMock.mockImplementationOnce(async () => { log.push("send 1"); return result("I don't know."); })
      .mockImplementationOnce(async () => { log.push("send 2"); return result(CLEAN); });
    const out = await runTenantCascade("t1", "q", { calls: rec });
    expect(out.attempts).toHaveLength(2);
    expect(log).toEqual([
      "open c1 GROQ llama-3.1-8b-instant", "send 1", "settle c1 llama-3.1-8b-instant 120/30",
      "open c2 ANTHROPIC claude-opus-4-1", "send 2", "settle c2 claude-opus-4-1 120/30",
    ]);
  });

  it("no recorder: nothing is written (flags OFF path unchanged)", async () => {
    listLinksMock.mockResolvedValue([link("ANTHROPIC", "claude-opus-4-1")]);
    runAgentLoopMock.mockResolvedValue(result(CLEAN));
    await expect(runTenantCascade("t1", "q")).resolves.toMatchObject({ answer: CLEAN });
  });

  it("a failed send is reported to the recorder (it decides cancel vs open) and still propagates", async () => {
    listLinksMock.mockResolvedValue([link("ANTHROPIC", "claude-opus-4-1")]);
    const b = recorder();
    runAgentLoopMock.mockRejectedValueOnce(new Error("socket hang up"));
    await expect(runTenantCascade("t1", "q", { calls: b.rec })).rejects.toThrow("socket hang up");
    expect(b.log).toEqual(["open c1 ANTHROPIC claude-opus-4-1", "failed c1 socket hang up"]);
  });

  it("a failed record refuses the request before any send", async () => {
    listLinksMock.mockResolvedValue([link("ANTHROPIC", "claude-opus-4-1")]);
    const { rec } = recorder();
    (rec.open as ReturnType<typeof vi.fn>).mockRejectedValueOnce(new Error("Conversation is closed"));
    await expect(runTenantCascade("t1", "q", { calls: rec })).rejects.toThrow("Conversation is closed");
    expect(runAgentLoopMock).not.toHaveBeenCalled();
  });

  it("an answered call is settled at the served model even when the response is then rejected", async () => {
    listLinksMock.mockResolvedValue([link("ANTHROPIC", "claude-opus-4-1")]);
    const { rec, log } = recorder();
    runAgentLoopMock.mockResolvedValueOnce(result(CLEAN, "claude-haiku-4-5", "ANTHROPIC"));
    await expect(runTenantSelectedCascade("t1", "q", { provider: "ANTHROPIC", model: "claude-opus-4-1" }, { calls: rec }))
      .rejects.toThrow(/identity mismatch/);
    expect(log).toEqual(["open c1 ANTHROPIC claude-opus-4-1", "settle c1 claude-haiku-4-5 120/30"]);
  });

  it("a call without a record (local endpoint) is still sent, never settled", async () => {
    listLinksMock.mockResolvedValue([link("OLLAMA", "llama3")]);
    const { rec } = recorder();
    (rec.open as ReturnType<typeof vi.fn>).mockResolvedValueOnce(null);
    runAgentLoopMock.mockResolvedValueOnce(result(CLEAN));
    await runTenantCascade("t1", "q", { calls: rec });
    expect(rec.settle).not.toHaveBeenCalled();
  });
});

describe("matchConversationCalls", () => {
  const settled = (micros: bigint, tin: bigint | null = 10n, tout: bigint | null = 5n) =>
    ({ state: "settled", actualMicros: micros, inputTokens: tin, outputTokens: tout });
  const open = { state: "open", actualMicros: null, inputTokens: null, outputTokens: null };
  const cancelled = { state: "cancelled", actualMicros: null, inputTokens: null, outputTokens: null };

  it("no total while the conversation is open or a call is open", () => {
    expect(matchConversationCalls("c", false, [settled(5n)])).toMatchObject({ status: "unknown", reason: "open", totalMicroUsd: null });
    expect(matchConversationCalls("c", true, [settled(5n), open])).toMatchObject({ status: "unknown", reason: "call-open", openCalls: 1 });
  });

  it("closed with every call closed: settled calls summed, cancelled add nothing", () => {
    expect(matchConversationCalls("c", true, [settled(5n), settled(7n, 1n, 2n), cancelled])).toEqual({
      version: "conversation-usage.v1", conversationId: "c", closed: true, status: "matched", final: true, openCalls: 0,
      totalMicroUsd: "12", calls: 2, cancelled: 1, tokens: { inputTokens: "11", outputTokens: "7" },
    });
    expect(matchConversationCalls("c", true, [])).toMatchObject({ status: "matched", totalMicroUsd: "0", calls: 0 });
  });

  it("missing tokens drop tokens only; malformed rows or a read cap make it unreadable", () => {
    expect(matchConversationCalls("c", true, [settled(5n, null, null)])).toMatchObject({ status: "matched", totalMicroUsd: "5", tokens: null });
    expect(matchConversationCalls("c", true, [{ state: "settled", actualMicros: null, inputTokens: null, outputTokens: null }]))
      .toMatchObject({ status: "unknown", reason: "unreadable" });
    expect(matchConversationCalls("c", true, null)).toMatchObject({ status: "unknown", reason: "unreadable" });
  });
});
