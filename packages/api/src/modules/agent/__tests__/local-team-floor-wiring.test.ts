/** EKP-05: runAgentLoop's local route hands the governed run's approval scope to the local loop. */
import { beforeEach, expect, it, vi } from "vitest";
import { runAgentLoop, type AgentGovContext } from "../claude";

const { local } = vi.hoisted(() => ({ local: vi.fn<typeof import("../claude-local").runLocalAgentLoop>() }));
vi.mock("../../../config/env", () => ({ env: { LLM_PROVIDER: "local" } }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../lib/db", () => ({ prisma: {} }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn() }));
vi.mock("../../../services/ai-client", () => ({ chatCompletion: vi.fn() }));
vi.mock("../../../services/provider-chain", () => ({ buildTenantProviderChain: vi.fn() }));
vi.mock("../../../services/trial-llm", () => ({ commitTrialRun: vi.fn(), refundTrialReservation: vi.fn() }));
vi.mock("../tool-executor", () => ({ executeTool: vi.fn() }));
vi.mock("../claude-local", () => ({ runLocalAgentLoop: local }));

const done = { finalContent: "done", turns: [], totalInputTokens: 0, totalOutputTokens: 0, totalCostUsd: 0, totalToolCalls: 0 };
const run = (govContext?: AgentGovContext) => runAgentLoop({
  systemPrompt: "test", userMessage: "go", toolNames: ["synthetic_tool"], tenantId: "tenant-A", govContext,
});
const gov = { tenantId: "tenant-A", runId: "run-A", companyId: "co-A", runStepId: "step-A" };

beforeEach(() => { local.mockReset().mockResolvedValue(done); });

it("passes tenant, company and the agent's autonomy of a governed run", async () => {
  await run({ ...gov, autonomy: "AUTONOMOUS" });
  expect(local.mock.calls[0][0].approval).toEqual({ tenantId: "tenant-A", companyId: "co-A", autonomy: "AUTONOMOUS" });
});

it("defaults a governed run without autonomy to BALANCED, like executeTool", async () => {
  await run(gov);
  expect(local.mock.calls[0][0].approval).toEqual({ tenantId: "tenant-A", companyId: "co-A", autonomy: "BALANCED" });
});

it("an ungoverned call carries no approval scope", async () => {
  await run();
  expect(local.mock.calls[0][0]).not.toHaveProperty("approval");
});

it.each([[undefined, false], ["manager", true], ["worker", true]] as const)(
  "hands over the run and step, and asks for tool_calls rows only in a %s loop (= %s)", async (hierarchical, recordCalls) => {
    const { prisma } = await import("../../../lib/db");
    Object.assign(prisma, { run: { findFirst: vi.fn(async () => ({ status: "RUNNING" })) } });
    await run({ ...gov, hierarchical });
    expect(local.mock.calls[0][0].audit).toEqual({ runId: "run-A", runStepId: "step-A", recordCalls, ...(hierarchical === "worker" ? { delegated: true } : {}) });
  });

it("AJS-12: an ungoverned call hands over its acting company", async () => {
  await runAgentLoop({ systemPrompt: "test", userMessage: "go", toolNames: ["synthetic_tool"], tenantId: "tenant-A", companyId: "co-A" });
  expect(local.mock.calls[0][0]).toMatchObject({ tenantId: "tenant-A", companyId: "co-A" });
});

it("an ungoverned call carries no run to record against", async () => {
  await run();
  expect(local.mock.calls[0][0]).not.toHaveProperty("audit");
});
