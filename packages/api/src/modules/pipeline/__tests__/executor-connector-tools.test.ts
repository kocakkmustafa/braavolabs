/**
 * BRA-243 — a tenant's installed connector tools reach a step ONLY when the step's agent lists them by name.
 * Drives the real executeStep; the agent loop is captured, the connector catalogue is stubbed.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("../../../config/env", () => ({
  env: {
    DATABASE_URL: "postgresql://x", JWT_SECRET: "x".repeat(40), ENCRYPTION_KEY: "0".repeat(64),
    NODE_ENV: "test", AUTH_COOKIE_MODE: false,
  },
}));

const runFindUnique = vi.hoisted(() => vi.fn());
const runStepCreate = vi.hoisted(() => vi.fn());
const runStepUpdate = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/db", () => ({
  prisma: {
    run: { findUnique: (...a: unknown[]) => runFindUnique(...a) },
    mcpRunActor: { findFirst: async () => null },
    runStep: { findFirst: async () => null, create: (...a: unknown[]) => runStepCreate(...a), update: (...a: unknown[]) => runStepUpdate(...a) },
    handoffLedger: { findFirst: vi.fn(() => Promise.resolve(null)), update: vi.fn(() => Promise.resolve({})) },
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

const listConnectorTools = vi.hoisted(() => vi.fn());
vi.mock("../../marketplace/dynamic-tools", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../marketplace/dynamic-tools")>();
  return { ...actual, listConnectorToolsForTenant: (...a: unknown[]) => listConnectorTools(...a) };
});

import { executeStep } from "../executor";

const READ = "mcp_acme_get_status";
const DELETE = "mcp_acme_delete_record";
const OTHER = "mcp_other_list_items";
const def = (name: string) => ({ name, description: name, inputSchema: { type: "object" }, handler: vi.fn(), meta: undefined });

const agentWith = (tools: unknown) => ({
  id: "agent-1", name: "A", role: "researcher", systemPrompt: "sys",
  tools, model: null, maxTokens: null, autonomy: "BALANCED",
});
const runWith = (tools: unknown) => ({
  id: "run-1", budgetUsd: 1,
  pipeline: { company: { id: "co-1", name: "Acme", tenantId: "tenant-1", agents: [agentWith(tools)] } },
});
const STEP_DEF = { name: "research", agentRole: "researcher", order: 0 };

async function loopExtraTools(agentTools: string[]): Promise<string[]> {
  runFindUnique.mockResolvedValue(runWith(agentTools));
  await executeStep("run-1", STEP_DEF, 0, {});
  expect(runAgentLoopMock).toHaveBeenCalledTimes(1);
  const p = runAgentLoopMock.mock.calls[0][0];
  return p.extraTools ? [...(p.extraTools as Map<string, unknown>).keys()].sort() : [];
}

beforeEach(() => {
  vi.clearAllMocks();
  runStepCreate.mockResolvedValue({ id: "rs-1", startedAt: new Date() });
  runStepUpdate.mockResolvedValue({});
  runAgentLoopMock.mockResolvedValue({
    finalContent: "ok", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0.1, totalToolCalls: 0,
  });
  listConnectorTools.mockResolvedValue([def(READ), def(DELETE), def(OTHER)]);
});

describe("BRA-243 executor splices only the agent's own connector tools", () => {
  it("an agent that lists no connector tool gets none, even though the tenant installed three", async () => {
    expect(await loopExtraTools(["get_time"])).toEqual([]);
  });

  it.each([READ, null, false, 42, { name: READ }, Array(201).fill(READ)].map(stored => ({ stored })))(
    "fails a malformed tool list before dispatch (#%#)", async ({ stored }) => {
      runFindUnique.mockResolvedValue(runWith(stored));
      const out = await executeStep("run-1", STEP_DEF, 0, {});
      expect(runAgentLoopMock).not.toHaveBeenCalled();
      expect(out).toMatchObject({ status: "FAILED", costUsd: 0, reasoning: "Step failed: Invalid stored agent tool list" });
    },
  );

  it("only offers distinct well-formed names, preserving the tenant connector", async () => {
    const remote = "mcp_acme_List.items-v1";
    listConnectorTools.mockResolvedValue([def(remote), def(DELETE)]);
    runFindUnique.mockResolvedValue(runWith(["get_time", [DELETE], 3, null, remote, remote, "bad name", { name: READ }]));
    await executeStep("run-1", STEP_DEF, 0, {});
    const config = runAgentLoopMock.mock.calls[0][0];
    expect(config.toolNames).toEqual(["get_time", remote]);
    expect([...config.extraTools.keys()]).toEqual([remote]);
  });

  it("an agent with an empty tool list gets none", async () => {
    expect(await loopExtraTools([])).toEqual([]);
  });

  it("only the connector tools named on the agent are offered", async () => {
    expect(await loopExtraTools(["get_time", READ])).toEqual([READ]);
  });

  it("several listed connector tools all work; the unlisted one stays out", async () => {
    expect(await loopExtraTools([READ, OTHER])).toEqual([OTHER, READ].sort());
  });

  it("a listed name that is not installed adds nothing (no phantom tool)", async () => {
    listConnectorTools.mockResolvedValue([def(READ)]);
    expect(await loopExtraTools([READ, "mcp_gone_tool"])).toEqual([READ]);
  });

  it("a prefix or wildcard-looking entry does not pull in other connector tools", async () => {
    expect(await loopExtraTools(["mcp_acme_", "mcp_acme_*", "mcp_*"])).toEqual([]);
  });

  it("the resolved tool definition is the tenant's own object, untouched", async () => {
    const mine = def(READ);
    listConnectorTools.mockResolvedValue([mine]);
    runFindUnique.mockResolvedValue(runWith([READ]));
    await executeStep("run-1", STEP_DEF, 0, {});
    expect(runAgentLoopMock.mock.calls[0][0].extraTools.get(READ)).toBe(mine);
  });
});
