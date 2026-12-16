/** BRA-111 — real local routing, synthetic database and CLI boundary. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgentLoop, type AgentGovContext } from "../claude";
import { ResumeClaimError } from "../resume-claim";

const { findFirst, local } = vi.hoisted(() => ({
  findFirst: vi.fn(),
  local: vi.fn<typeof import("../claude-local").runLocalAgentLoop>(),
}));
vi.mock("../../../config/env", () => ({ env: { LLM_PROVIDER: "local" } }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: { run: { findFirst } } }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../services/ai-client", () => ({ chatCompletion: vi.fn() }));
vi.mock("../../../services/provider-chain", () => ({ buildTenantProviderChain: vi.fn() }));
vi.mock("../../../services/trial-llm", () => ({ commitTrialRun: vi.fn(), refundTrialReservation: vi.fn() }));
vi.mock("../tool-executor", () => ({ executeTool: vi.fn() }));
vi.mock("../claude-local", () => ({ runLocalAgentLoop: local }));

const gov = { tenantId: "tenant-A", runId: "run-A", companyId: "co-A", runStepId: "step-A" };
const run = (govContext?: AgentGovContext) => runAgentLoop({
  systemPrompt: "test", userMessage: "go", toolNames: [], tenantId: gov.tenantId, govContext,
});
const done = { finalContent: "done", turns: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0, totalToolCalls: 0 };
function expectScopedReads() {
  expect(findFirst).toHaveBeenCalled();
  for (const [query] of findFirst.mock.calls) {
    expect(query.where).toMatchObject({ id: gov.runId, pipeline: { company: { tenantId: gov.tenantId } } });
  }
}

beforeEach(() => {
  findFirst.mockReset().mockResolvedValue({ status: "RUNNING" });
  local.mockReset().mockResolvedValue(done);
});

describe.each(["manager", "worker"] as const)("hierarchical local %s", (hierarchical) => {
  const context = { ...gov, hierarchical };

  it.each(["PENDING", "PAUSED", "WAITING_APPROVAL", "CANCELLED", "FAILED", "COMPLETED", "missing", "outage"])(
    "refuses entry before the local loop when the run is %s", async (status) => {
      if (status === "outage") findFirst.mockRejectedValue(new Error("synthetic read failure"));
      else findFirst.mockResolvedValue(status === "missing" ? null : { status });
      await expect(run(context)).rejects.toThrow();
      expectScopedReads();
      expect(local).not.toHaveBeenCalled();
    },
  );

  it.each(["PAUSED", "outage"])("checks again before a later local call after %s", async (status) => {
    const dispatch = vi.fn();
    local.mockImplementationOnce(async (callbacks) => {
      await callbacks.assertResumeClaim?.();
      dispatch();
      if (status === "outage") findFirst.mockRejectedValue(new Error("synthetic read failure"));
      else findFirst.mockResolvedValue({ status });
      await callbacks.assertResumeClaim?.();
      dispatch();
      return done;
    });
    await expect(run(context)).rejects.toThrow();
    expectScopedReads();
    expect(local).toHaveBeenCalledOnce();
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it("preserves the original ownership check before entry and on subsequent calls", async () => {
    const lost = new ResumeClaimError(true);
    const owner = vi.fn(async () => {}).mockRejectedValue(lost);
    await expect(run({ ...context, assertResumeClaim: owner })).rejects.toBe(lost);
    expect(local).not.toHaveBeenCalled();
    owner.mockResolvedValue(undefined);
    local.mockImplementationOnce(async (callbacks) => {
      await callbacks.assertResumeClaim?.();
      owner.mockRejectedValue(lost);
      await callbacks.assertResumeClaim?.();
      return done;
    });
    await expect(run({ ...context, assertResumeClaim: owner })).rejects.toBe(lost);
    expect(local).toHaveBeenCalledOnce();
    expectScopedReads();
  });
});

it("leaves bare and sequential local calls outside the hierarchical status check", async () => {
  const owner = vi.fn(async () => {});
  await expect(run()).resolves.toEqual(done);
  await expect(run({ ...gov, sequential: true, assertResumeClaim: owner })).resolves.toEqual(done);
  expect(findFirst).not.toHaveBeenCalled();
  expect(local.mock.calls[0][0].assertResumeClaim).toBeUndefined();
  expect(local.mock.calls[1][0].assertResumeClaim).toBe(owner);
});
