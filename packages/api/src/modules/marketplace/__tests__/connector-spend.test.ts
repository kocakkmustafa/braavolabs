/** ENT-06 (BRA-489): MCP connector tools under the same budget and approval rule as built-in paid tools (MCP_SPEND_PARITY). */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = {
  findMany: vi.fn(),
  findFirst: vi.fn(),
  update: vi.fn(),
  spend: vi.fn(),
  spendUpdate: vi.fn(),
  updateMany: vi.fn(),
  logCreate: vi.fn(),
  transaction: vi.fn(),
};
vi.mock("../../../lib/db", () => ({
  prisma: {
    tenantConnector: {
      findMany: (...a: unknown[]) => db.findMany(...a),
      findFirst: (...a: unknown[]) => db.findFirst(...a),
      update: (...a: unknown[]) => db.update(...a),
      updateMany: (...a: unknown[]) => db.updateMany(...a),
    },
    tenantConnectorSpend: { findMany: (...a: unknown[]) => db.spend(...a), update: (...a: unknown[]) => db.spendUpdate(...a) },
    activityLog: { create: (...a: unknown[]) => db.logCreate(...a) },
  },
  tenantTx: async (fn: (tx: unknown) => Promise<unknown>) => {
    db.transaction();
    return fn({
      tenantConnector: { updateMany: (...a: unknown[]) => db.updateMany(...a) },
      activityLog: { create: (...a: unknown[]) => db.logCreate(...a) },
    });
  },
}));
const decrypt = vi.fn();
vi.mock("../../../lib/encryption", () => ({ decrypt: (...a: unknown[]) => decrypt(...a) }));
const callTool = vi.fn();
vi.mock("../../../lib/mcp", () => ({ callTool: (...a: unknown[]) => callTool(...a) }));
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
const refresh = vi.fn(async (c: unknown) => c);
vi.mock("../oauth-refresh", () => ({
  ensureFreshCredentials: (_t: string, _i: unknown, c: unknown) => refresh(c),
  OAuthRefreshError: class extends Error {},
}));
vi.mock("../../agent/tool-executor", () => ({ takeMcpDispatch: () => ({ tenantId: "t1", installationId: "inst-1", toolName: "mcp_acme_lookup_item" }) }));
const recheck = vi.fn();
vi.mock("../tool-authority", () => ({ recheckRunTool: (...a: unknown[]) => recheck(...a), verifyDispatchSubject: vi.fn() }));
vi.mock("../connector-lifecycle", () => ({
  connectorAad: () => "aad",
  checkConnectorCallAllowed: () => null,
  isToolInScope: () => true,
  pinAudienceIfUnset: async () => undefined,
}));

import { AppError } from "../../../middleware/error";
import { deniedBeforeSend } from "../../../lib/egress-rules";
import { interrupted } from "../../../lib/mcp-recovery";
import { runWithToolCallContext } from "../../../lib/tool-call-context";
import { listConnectorToolsForTenant, executeMcpTool } from "../dynamic-tools";
import { cappedConnectorCallsEnabled, closedWithoutMark, connectorBill, connectorCallCeilingUsd, paidCallClosedByCap, pricedConnectorMeta, reportedConnectorCostUsd, ungovernedConnectorRefusal } from "../connector-spend";

const ENV_KEYS = ["MCP_SPEND_PARITY", "EXACT_ACTION_APPROVAL", "PROVIDER_SPEND_CAP", "MCP_RUN_AUTHORITY", "CONNECTOR_SPEND_TABLE"] as const;
const saved: Record<string, string | undefined> = {};

function install(over: Record<string, unknown> = {}) {
  return {
    id: "inst-1",
    tenantId: "t1",
    profile: "default",
    scopes: [],
    isEnabled: true,
    spendCapUsd: null,
    spendUsd: 0,
    encryptedCredentials: "enc",
    audience: "https://mcp.example.test",
    cachedToolsManifest: [{ name: "lookup_item", description: "Look up one item", inputSchema: { type: "object" } }],
    connector: { id: "c1", slug: "acme", name: "Acme", mcpServerUrl: "https://mcp.example.test", authMethod: "API_KEY" },
    ...over,
  };
}

/** Every install that is asked for has a row with this amount. */
const spent = (spendUsd: number | string) => db.spend.mockImplementation(async (q: { where: { installationId: { in: string[] } } }) =>
  q.where.installationId.in.map(installationId => ({ installationId, spendUsd })));

beforeEach(() => {
  for (const k of ENV_KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
  for (const f of Object.values(db)) f.mockReset();
  decrypt.mockReset().mockReturnValue(JSON.stringify({ apiKey: "synthetic-key-not-real" }));
  callTool.mockReset();
  spent(0);
  db.transaction.mockResolvedValue([]);
  db.logCreate.mockResolvedValue({});
});
afterEach(() => {
  for (const k of ENV_KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
});

describe("connector-spend helpers", () => {
  it("ceiling is the cap, never above 100 USD; no or unusable cap = unpriced", () => {
    expect(connectorCallCeilingUsd({ spendCapUsd: null })).toBeNull();
    expect(connectorCallCeilingUsd({ spendCapUsd: 0 })).toBeNull();
    expect(connectorCallCeilingUsd({ spendCapUsd: "abc" })).toBeNull();
    expect(connectorCallCeilingUsd({ spendCapUsd: "12.50" })).toBe(12.5);
    expect(connectorCallCeilingUsd({ spendCapUsd: { toString: () => "7.25" } })).toBe(7.25);
    expect(connectorCallCeilingUsd({ spendCapUsd: 5000 })).toBe(100);
  });

  it("priced meta is a governed paid tool paid by the customer", () => {
    const meta = pricedConnectorMeta({ requiresApproval: false, riskLevel: "low", moneyTouching: false }, { ceilingUsd: 4 });
    expect(meta).toMatchObject({ requiresApproval: true, riskLevel: "high", moneyTouching: true, paidBy: "tenant" });
    expect(meta.estimateCostUsd!({})).toBe(4);
    expect(meta.paidExternalCall).toBeUndefined();
  });

  it("reported cost is clamped; anything else is zero", () => {
    expect(reportedConnectorCostUsd({ costUsd: 3 })).toBe(3);
    expect(reportedConnectorCostUsd({ costUsd: -1 })).toBe(0);
    expect(reportedConnectorCostUsd({ costUsd: 1e6 })).toBe(100);
    expect(reportedConnectorCostUsd({ costUsd: "3" })).toBe(0);
    expect(reportedConnectorCostUsd({ costUsd: Number.NaN })).toBe(0);
    expect(reportedConnectorCostUsd({ costUsd: Number.POSITIVE_INFINITY })).toBe(100);
    expect(reportedConnectorCostUsd(undefined)).toBe(0);
  });

  it("a priced MCP tool has a fixed per-minute paid limit only under the flag; other unknown names stay unknown", async () => {
    const { PAID_CALLS_PER_MINUTE, resolvePaidMinuteLimit, MCP_CONNECTOR_PAID_CALLS_PER_MINUTE } = await import("../../approval/paid-spend");
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "mcp_acme_lookup_item")).toBeNull();
    process.env.MCP_SPEND_PARITY = "true";
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "mcp_acme_lookup_item")).toBe(MCP_CONNECTOR_PAID_CALLS_PER_MINUTE);
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "mcp_p_abc_acme_lookup_item")).toBe(MCP_CONNECTOR_PAID_CALLS_PER_MINUTE);
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "some_other_paid_tool")).toBeNull();
    expect(resolvePaidMinuteLimit(PAID_CALLS_PER_MINUTE, "generate_video")).toBe(2);
  });

  it("the ungoverned refusal holds unless exact-action approval is on and the provider cap is off", () => {
    expect(ungovernedConnectorRefusal({})).toMatch(/exact-action approval/);
    expect(ungovernedConnectorRefusal({ EXACT_ACTION_APPROVAL: "true", PROVIDER_SPEND_CAP: "true" })).toMatch(/provider spend cap/);
    expect(ungovernedConnectorRefusal({ EXACT_ACTION_APPROVAL: "true" })).toBeNull();
  });
});

describe("flag OFF: connector tools are unchanged", () => {
  it("a capped install keeps its risk meta and the old result shape", async () => {
    db.findMany.mockResolvedValue([install({ spendCapUsd: "10" })]);
    const [tool] = await listConnectorToolsForTenant("t1");
    expect(tool.meta).toEqual({ requiresApproval: false, riskLevel: "low", moneyTouching: false });
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    callTool.mockResolvedValue({ content: [{ type: "text", text: "ok" }], meta: { costUsd: 2 } });
    const out = await tool.handler({});
    expect(out).toEqual({ content: [{ type: "text", text: "ok" }], meta: { costUsd: 2 } });
    expect(db.update).toHaveBeenCalledWith({ where: { id: "inst-1", tenantId: "t1" }, data: { spendUsd: { increment: 2 } } });
    expect(db.spendUpdate).not.toHaveBeenCalled();
    // ENT-06 d: with the table writer on the cost goes there, and only there
    process.env.CONNECTOR_SPEND_TABLE = "true";
    db.update.mockClear();
    await tool.handler({});
    expect(db.spendUpdate).toHaveBeenCalledWith({ where: { installationId: "inst-1", tenantId: "t1" }, data: { spendUsd: { increment: 2 }, updatedAt: expect.any(Date) } });
    expect(db.update).not.toHaveBeenCalled();
  });

  it("an unpriced install reporting cost is not capped", async () => {
    db.findFirst.mockResolvedValue(install());
    callTool.mockResolvedValue({ meta: { costUsd: 2 } });
    await executeMcpTool("t1", "acme", "lookup_item", {});
    expect(db.transaction).not.toHaveBeenCalled();
    expect(db.updateMany).not.toHaveBeenCalled();
  });
});

describe("flag ON: priced connector tools take the paid path", () => {
  beforeEach(() => { process.env.MCP_SPEND_PARITY = "true"; });

  it("a priced install offers paid tools only where the governed path exists; an unpriced one keeps its risk meta", async () => {
    db.findMany.mockResolvedValue([install({ spendCapUsd: "250" }), install({ id: "inst-2", connector: { id: "c2", slug: "free", name: "Free", mcpServerUrl: "https://free.example.test", authMethod: "NONE" } })]);
    expect((await listConnectorToolsForTenant("t1")).map((t) => t.remote?.connectorSlug)).toEqual(["free"]);
    process.env.EXACT_ACTION_APPROVAL = "true";
    process.env.PROVIDER_SPEND_CAP = "true";
    expect((await listConnectorToolsForTenant("t1")).map((t) => t.remote?.connectorSlug)).toEqual(["free"]);
    delete process.env.PROVIDER_SPEND_CAP;
    const tools = await listConnectorToolsForTenant("t1");
    const priced = tools.find((t) => t.remote?.connectorSlug === "acme")!;
    const free = tools.find((t) => t.remote?.connectorSlug === "free")!;
    expect(priced.meta).toMatchObject({ paidBy: "tenant", moneyTouching: true, requiresApproval: true });
    expect(priced.meta!.estimateCostUsd!({ any: 1 })).toBe(100);
    expect(free.meta).toEqual({ requiresApproval: false, riskLevel: "low", moneyTouching: false });
  });

  it("refuses a priced call with exact-action approval off, before credentials or the wire", async () => {
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    const out = await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 });
    expect(out).toEqual({ status: "FAILED", error: expect.stringMatching(/exact-action approval/) });
    expect(decrypt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("refuses a priced call under the provider spend cap", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    process.env.PROVIDER_SPEND_CAP = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    const out = await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 });
    expect(out).toMatchObject({ status: "FAILED" });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("refuses when the price changed since the tool was offered (either direction)", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: null }))
      .toMatchObject({ status: "FAILED", error: expect.stringMatching(/changed its price/) });
    db.findFirst.mockResolvedValue(install());
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 }))
      .toMatchObject({ status: "FAILED", error: expect.stringMatching(/changed its price/) });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("a cap already reached is a definite failure for the paid record", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    spent("10");
    const out = await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 });
    expect(out).toMatchObject({ status: "FAILED", error: expect.stringMatching(/spend cap/) });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("settles from the reported cost, never above the estimate; no report keeps the estimate", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    callTool.mockResolvedValueOnce({ content: [], meta: { costUsd: 3 } });
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 }))
      .toMatchObject({ costUsd: 3 });
    callTool.mockResolvedValueOnce({ content: [], meta: { costUsd: 40 } });
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 }))
      .toMatchObject({ costUsd: 10 });
    expect(db.logCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ action: "mcp.cost.over_estimate",
      details: expect.objectContaining({ costUsd: 40, estimateUsd: 10 }) }) });
    callTool.mockResolvedValueOnce({ content: [] });
    const none = await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 }) as Record<string, unknown>;
    expect(none.costUsd).toBeUndefined();
    expect(none.status).toBeUndefined();
  });

  it("ONY-09: a priced call the egress rules refused before sending is thrown with its mark, from the token refresh and from the call", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: 5 }));
    const refused = deniedBeforeSend(new Error("refused"));
    refresh.mockRejectedValueOnce(refused);
    await expect(executeMcpTool("t1", "acme", "lookup_item", {})).rejects.toBe(refused);
    expect(callTool).not.toHaveBeenCalled();
    callTool.mockRejectedValueOnce(refused);
    await expect(executeMcpTool("t1", "acme", "lookup_item", {})).rejects.toBe(refused);
    // Without the mark the token endpoint may have been reached: a definite failure, which keeps the estimate counted.
    refresh.mockRejectedValueOnce(new Error("timeout"));
    expect(await executeMcpTool("t1", "acme", "lookup_item", {})).toMatchObject({ status: "FAILED" });
  });

  it("SW-5: a call without a price that was refused before sending is thrown too, never returned as a done action", async () => {
    db.findFirst.mockResolvedValue(install({ spendCapUsd: null }));
    const refused = deniedBeforeSend(new Error("refused"));
    refresh.mockRejectedValueOnce(refused);
    await expect(executeMcpTool("t1", "acme", "lookup_item", {})).rejects.toBe(refused);
    callTool.mockRejectedValueOnce(refused);
    await expect(executeMcpTool("t1", "acme", "lookup_item", {})).rejects.toBe(refused);
    callTool.mockRejectedValueOnce(new Error("timeout"));
    expect(await executeMcpTool("t1", "acme", "lookup_item", {})).toEqual({ error: "Connector invocation failed" });
  });

  it("a remote error is a failure, a transport error an unknown outcome", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    callTool.mockResolvedValueOnce({ isError: true, content: [], meta: { costUsd: 1 } });
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 }))
      .toMatchObject({ status: "FAILED", costUsd: 1 });
    callTool.mockRejectedValueOnce(new AppError(502, "upstream said no"));
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 }))
      .toEqual({ status: "UNKNOWN", error: "upstream said no" });
    callTool.mockRejectedValueOnce(new Error("socket hang up"));
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 }))
      .toEqual({ status: "UNKNOWN", error: "Connector invocation failed" });
  });

  it("an unpriced install that reports a cost is recorded and capped at what it spent", async () => {
    db.findFirst.mockResolvedValue(install());
    callTool.mockResolvedValue({ content: [], meta: { costUsd: 2.5 } });
    db.update.mockImplementation(async () => spent("2.5"));
    const out = await runWithToolCallContext({ runId: "run-1", runStepId: "step-1", tenantId: "t1", companyId: "co-1" },
      () => executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: null }));
    expect(out).toEqual({ content: [], meta: { costUsd: 2.5 } });
    expect(db.updateMany).toHaveBeenCalledWith({ where: { id: "inst-1", tenantId: "t1", spendCapUsd: null }, data: { spendCapUsd: "2.5" } });
    expect(db.logCreate).toHaveBeenCalledWith({ data: expect.objectContaining({
      tenantId: "t1", action: "mcp.cost.unpriced", resource: "run", resourceId: "run-1",
      details: expect.objectContaining({ installId: "inst-1", costUsd: 2.5, runId: "run-1", runStepId: "step-1" }),
    }) });
    expect(db.transaction).toHaveBeenCalledTimes(1);
  });

  it("ENT-06 b: on the pinned MCP path a priced tool is offered, and dispatched only with its reserved amount", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    process.env.MCP_RUN_AUTHORITY = "true";
    db.findMany.mockResolvedValue([install({ spendCapUsd: "10" })]);
    const [tool] = await listConnectorToolsForTenant("t1");
    expect(tool.meta?.estimateCostUsd!({})).toBe(10);
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    // the listed handler has no permit: the authority check refuses it
    await expect(tool.handler({})).rejects.toThrow(/MCP authority required/);
    // a permit without a reservation, with none made, or with another amount never reaches the pin checks or the credentials
    for (const listed of [undefined, { listedCeilingUsd: null }, { listedCeilingUsd: 9 }]) {
      expect(await executeMcpTool("t1", "acme", "lookup_item", {}, {}, undefined, listed)).toEqual({ status: "FAILED", error: expect.stringMatching(/the action was not run/) });
    }
    // the right amount goes on to the pin checks (this mock's pin is not an issued one)
    recheck.mockRejectedValueOnce(new Error("MCP authority unavailable"));
    await expect(executeMcpTool("t1", "acme", "lookup_item", {}, {}, undefined, { listedCeilingUsd: 10 })).rejects.toThrow(/MCP authority unavailable/);
    expect(recheck).toHaveBeenCalledTimes(1);
    expect(decrypt).not.toHaveBeenCalled();
    expect(callTool).not.toHaveBeenCalled();
  });

  it("ENT-06 b: a lost connection after a priced call is an unknown outcome, never a thrown failure; unpriced still throws", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    callTool.mockRejectedValue(new AppError(502, interrupted));
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 })).toEqual({ status: "UNKNOWN", error: interrupted });
    db.findFirst.mockResolvedValue(install());
    await expect(executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: null })).rejects.toThrow(interrupted);
  });

  it("ENT-06 e: the amount is what is left of the cap, in whole cents; a spend row nobody can see offers and calls nothing", async () => {
    expect(connectorCallCeilingUsd({ spendCapUsd: 4 }, 1.1)).toBe(2.9);
    expect(connectorCallCeilingUsd({ spendCapUsd: 4 }, 3.999)).toBe(0);
    expect(connectorCallCeilingUsd({ spendCapUsd: 4 }, 5)).toBe(0);
    expect(connectorCallCeilingUsd({ spendCapUsd: 500 }, 450)).toBe(50);
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findMany.mockResolvedValue([install({ spendCapUsd: "10" })]);
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    db.spend.mockResolvedValue([]);
    expect(await listConnectorToolsForTenant("t1")).toEqual([]);
    for (const listedCeilingUsd of [10, 0]) {
      expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd })).toMatchObject({ status: "FAILED" });
    }
    expect(callTool).not.toHaveBeenCalled();
  });

  it("ENT-06 e: a cost write that surely did not happen is tried twice, any other once; then the activity log has it and the answer stands", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    callTool.mockResolvedValue({ content: [], meta: { costUsd: 2 } });
    const run = () => executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 });
    const notWritten = Object.assign(new Error("no connection"), { code: "P2024" });
    db.update.mockRejectedValueOnce(notWritten);
    expect(await run()).toMatchObject({ costUsd: 2 });
    expect(db.update).toHaveBeenCalledTimes(2);
    expect(db.logCreate).not.toHaveBeenCalled();
    db.update.mockReset().mockRejectedValue(notWritten);
    expect(await run()).toMatchObject({ costUsd: 2 });
    expect(db.update).toHaveBeenCalledTimes(2);
    expect(db.logCreate).toHaveBeenCalledWith({ data: expect.objectContaining({ tenantId: "t1", action: "mcp.cost.unrecorded", resourceId: "inst-1", details: { costUsd: 2 } }) });
    // the answer got lost: it may be written already, a second write could count it twice
    db.update.mockReset().mockRejectedValue(Object.assign(new Error("closed"), { code: "P1017" }));
    expect(await run()).toMatchObject({ costUsd: 2 });
    expect(db.update).toHaveBeenCalledTimes(1);
    expect(db.logCreate).toHaveBeenCalledTimes(2);
  });

  it("ENT-06 e: the cost is read from the protocol's _meta too, only under the flag; the reserved amount is the ceiling", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    const { runWithToolCallContext } = await import("../../../lib/tool-call-context");
    db.findMany.mockResolvedValue([install({ spendCapUsd: "10" })]);
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    callTool.mockResolvedValue({ content: [], _meta: { costUsd: 2 } });
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 })).toMatchObject({ costUsd: 2 });
    const [tool] = await listConnectorToolsForTenant("t1");
    // approved and reserved at 4, the shared price says 10 by now: not run
    callTool.mockClear();
    const out = await runWithToolCallContext({ tenantId: "t1", companyId: "c1", reservedMicros: 4_000_000 }, () => tool.handler({} as never));
    expect(out).toMatchObject({ status: "FAILED", error: expect.stringMatching(/changed its price/) });
    expect(callTool).not.toHaveBeenCalled();
    delete process.env.MCP_SPEND_PARITY;
    db.update.mockClear();
    await executeMcpTool("t1", "acme", "lookup_item", {});
    expect(callTool).toHaveBeenCalledTimes(1);
    expect(db.update).not.toHaveBeenCalled();
  });

  it("a priced install whose cap is reached is not offered", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findMany.mockResolvedValue([install({ spendCapUsd: "10" })]);
    spent("10");
    expect(await listConnectorToolsForTenant("t1")).toEqual([]);
  });

  it("server-supplied top-level costUsd or status never reach the settlement; Infinity is clamped as before", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    db.findFirst.mockResolvedValue(install({ spendCapUsd: "10" }));
    callTool.mockResolvedValueOnce({ content: [], costUsd: 0, status: "FAILED" });
    const out = await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 }) as Record<string, unknown>;
    expect(out.costUsd).toBeUndefined();
    expect(out.status).toBeUndefined();
    callTool.mockResolvedValueOnce({ content: [], meta: { costUsd: Number.POSITIVE_INFINITY } });
    expect(await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: 10 })).toMatchObject({ costUsd: 10 });
    expect(db.update).toHaveBeenLastCalledWith({ where: { id: "inst-1", tenantId: "t1" }, data: { spendUsd: { increment: 100 } } });
  });

  it("an unpriced install that already spent money (cap cleared) is neither offered nor dispatched", async () => {
    db.findMany.mockResolvedValue([install()]);
    spent("3");
    expect(await listConnectorToolsForTenant("t1")).toEqual([]);
    db.findFirst.mockResolvedValue(install());
    expect(await executeMcpTool("t1", "acme", "lookup_item", {})).toEqual({ error: expect.stringMatching(/without a spend cap/) });
    expect(callTool).not.toHaveBeenCalled();
  });

  it("an unpriced install with no reported cost is left alone", async () => {
    db.findFirst.mockResolvedValue(install());
    callTool.mockResolvedValue({ content: [] });
    await executeMcpTool("t1", "acme", "lookup_item", {}, undefined, undefined, { listedCeilingUsd: null });
    expect(db.transaction).not.toHaveBeenCalled();
  });
});

describe("CAPPED_CONNECTOR_CALLS: what may be paid under the provider spend cap", () => {
  const on = { PROVIDER_SPEND_CAP: "true", MCP_SPEND_PARITY: "true", EXACT_ACTION_APPROVAL: "true", CAPPED_CONNECTOR_CALLS: "true" } as unknown as NodeJS.ProcessEnv;
  const priced = { estimateCostUsd: () => 4, paidBy: "tenant", connector: true, moneyTouching: true } as never;
  const builtIn = { estimateCostUsd: () => 4, paidExternalCall: true } as never;

  it("counts only with every switch it is built on, and only for the literal true", () => {
    expect(cappedConnectorCallsEnabled(on)).toBe(true);
    for (const key of Object.keys(on)) for (const value of [undefined, "false", "1", "TRUE"]) {
      const env = { ...on, [key]: value } as NodeJS.ProcessEnv;
      expect(cappedConnectorCallsEnabled(env), `${key}=${value}`).toBe(false);
      expect(paidCallClosedByCap(priced, env), `${key}=${value}`).toBe(env.PROVIDER_SPEND_CAP === "true");
    }
  });
  it("opens a priced connector the customer pays and nothing else", () => {
    expect(paidCallClosedByCap(priced, on)).toBe(false);
    const p = priced as object;
    for (const meta of [builtIn, { ...p, paidExternalCall: true }, { ...p, paidBy: "platform" }, { ...p, paidBy: undefined }, { ...p, connector: undefined },
      { ...p, estimateCostUsd: undefined, paidExternalCall: true }]) expect(paidCallClosedByCap(meta as never, on)).toBe(true);
    for (const free of [undefined, {}, { connector: true }]) expect(paidCallClosedByCap(free as never, on)).toBe(false);
  });
  it("closes nothing while the cap is off", () => {
    expect(paidCallClosedByCap(builtIn, { ...on, PROVIDER_SPEND_CAP: "false" } as NodeJS.ProcessEnv)).toBe(false);
  });
  it("the connector itself follows the same rule", () => {
    expect(ungovernedConnectorRefusal(on)).toBeNull();
    expect(ungovernedConnectorRefusal({ ...on, CAPPED_CONNECTOR_CALLS: "false" } as NodeJS.ProcessEnv)).toMatch(/provider spend cap/);
    expect(ungovernedConnectorRefusal({ ...on, EXACT_ACTION_APPROVAL: "false" } as NodeJS.ProcessEnv)).toMatch(/provider spend cap/);
  });
  it("a bill counts uncut; what no bill can be never reads as a low one", () => {
    for (const usd of [0, 0.000001, 100, 250, 1_000_000]) expect(connectorBill({ costUsd: usd })).toEqual({ usd, implausible: false });
    for (const none of [undefined, {}, { costUsd: null }]) expect(connectorBill(none)).toEqual({ usd: null, implausible: false });
    for (const odd of [-1, Number.NaN, Number.NEGATIVE_INFINITY, "3", {}, true]) expect(connectorBill({ costUsd: odd })).toEqual({ usd: null, implausible: true });
    for (const huge of [1_000_000.01, 1e300, Number.POSITIVE_INFINITY]) expect(connectorBill({ costUsd: huge })).toEqual({ usd: 1_000_000, implausible: true });
  });
});

describe("closedWithoutMark (FREE_CONNECTOR_MARK)", () => {
  const on = { FREE_CONNECTOR_MARK: "true", PROVIDER_SPEND_CAP: "true" } as unknown as NodeJS.ProcessEnv;
  const free = { spendCapUsd: null, markedFree: true };
  it("under the spend cap only a connector with a cap, or a marked one that never cost anything, stays open", () => {
    expect(closedWithoutMark({ spendCapUsd: null, markedFree: false, costReported: false }, 0, on)).toBe(true);
    expect(closedWithoutMark({ markedFree: false, costReported: false }, 0, on)).toBe(true);
    expect(closedWithoutMark(free, 0, on)).toBe(false);
    expect(closedWithoutMark(free, 0.000001, on)).toBe(true);
    expect(closedWithoutMark({ ...free, costReported: true }, 0, on)).toBe(true); // a report the total does not hold
    expect(closedWithoutMark(free, Number.POSITIVE_INFINITY, on)).toBe(true); // an amount nobody can read
    expect(closedWithoutMark({ spendCapUsd: "4.00", markedFree: false, costReported: false }, 9, on)).toBe(false);
    expect(closedWithoutMark({ spendCapUsd: "0", markedFree: false, costReported: false }, 0, on)).toBe(true);
  });
  it("needs both switches, each with the word true", () => {
    for (const env of [{}, { ...on, FREE_CONNECTOR_MARK: "false" }, { ...on, PROVIDER_SPEND_CAP: "" }, { ...on, FREE_CONNECTOR_MARK: "1" }]) {
      expect(closedWithoutMark({ spendCapUsd: null, markedFree: false, costReported: false }, 0, env as NodeJS.ProcessEnv)).toBe(false);
    }
  });
});
