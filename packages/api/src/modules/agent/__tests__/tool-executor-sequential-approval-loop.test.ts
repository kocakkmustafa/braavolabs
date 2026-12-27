/**
 * BRA-214/BRA-226: EXACT_ACTION_APPROVAL kapalıyken (canlı ayar) executeTool onay verildikten sonra
 * AYNI çağrı kapıya yeniden gelirse yeniden onay ister mi? (EVET: kapı APPROVED satıra bakmaz.)
 *
 * Karakterizasyon testi (yalnız executeTool halkası). Bayrak kapalıyken tek kullanımlık hibe yoktur
 * (tool-executor.ts, isExactActionApprovalEnabled dalı), yani kapı önceki APPROVED satırına hiç bakmaz.
 * DİKKAT: sıralı koşuda bu çağrı onay sonrası ikinci kez GELMEZ: onay bekleyen çağrıyı içeren adım COMPLETED yazılır
 * ve yeniden kuyruğa girince atlanır (pipeline/__tests__/sequential-approval-fate.test.ts). Yani sıralıda sonuç döngü
 * değil, onaylanan çağrının hiç çalışmamasıdır; yeniden onay isteme yalnız çağrı başka yoldan yeniden gelirse
 * (hiyerarşik checkpoint'ten sürme, elle adım yeniden koşma) görülür.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
// Who may still decide is not the matter here: decider-right.test.ts and db/approver-right-lost.db.test.ts.
vi.mock("../../approval/decider-right", async (original) => ({ ...await original<typeof import("../../approval/decider-right")>(), deciderStands: async () => true }));

const approvalCreate = vi.hoisted(() => vi.fn());
const approvalRead = vi.hoisted(() => vi.fn());

vi.mock("../../../lib/db", () => ({
  tenantTx: async (fn: (tx: unknown) => unknown) => fn((await import("../../../lib/db")).prisma), // a card and its run in one unit
  prisma: {
    approval: {
      create: (...a: unknown[]) => approvalCreate(...a),
      findFirst: (...a: unknown[]) => approvalRead(...a),
      findMany: (...a: unknown[]) => approvalRead(...a),
      updateMany: (...a: unknown[]) => approvalRead(...a),
      deleteMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    run: {
      findFirst: async (args: { select: Record<string, boolean> }) => {
        const snap: Record<string, unknown> = {};
        for (const k of Object.keys(args.select)) snap[k] = k === "status" ? "RUNNING" : null;
        return snap;
      },
      updateMany: async () => ({ count: 1 }),
    },
    activityLog: { create: vi.fn().mockResolvedValue({}) },
    toolCall: { create: vi.fn().mockResolvedValue({}) },
    company: { findFirst: vi.fn() },
  },
}));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../../lib/runEvents", () => ({ publishRunEvent: vi.fn().mockResolvedValue(undefined) }));

import { evaluate } from "../../../../../braavo-core/src/tool-restrictions";
import { mcpRestriction, type McpRestrictions } from "../tool-policy-config";
vi.mock("../../approval/grant-clock", () => ({ grantClock: async () => new Date() }));

import { executeTool } from "../tool-executor";

const handler = vi.fn().mockResolvedValue({ ok: true });
const tool = {
  name: "paid_x",
  description: "paid",
  inputSchema: { type: "object", properties: {} },
  meta: { requiresApproval: false, riskLevel: "medium" as const, moneyTouching: true },
  handler,
};
const ctx = {
  runId: "run-1", runStepId: "step-1", companyId: "company-a", tenantId: "tenant-a",
  autonomy: "AUTONOMOUS" as const, extraTools: new Map([[tool.name, tool as never]]),
};

beforeEach(() => {
  vi.clearAllMocks();
  delete process.env.EXACT_ACTION_APPROVAL;
  let n = 0;
  approvalCreate.mockImplementation(async () => ({ id: `appr-${++n}` }));
  // Kapı bir APPROVED satırı bulsaydı bile bunu görmesi için okuma yolları APPROVED döndürür.
  approvalRead.mockResolvedValue({ id: "appr-1", status: "APPROVED", count: 1 });
});

describe("sıralı yol, bayrak KAPALI: onaylanmış harcama aynı çağrıda yeniden onay ister mi", () => {
  it("ilk çağrı: onay satırı açılır, işleyici çalışmaz", async () => {
    const res = await executeTool(tool.name, { q: "a" }, ctx);
    expect(res.status).toBe("PENDING_APPROVAL");
    expect(approvalCreate).toHaveBeenCalledTimes(1);
    expect(handler).not.toHaveBeenCalled();
  });

  it("onay APPROVED olduktan sonra AYNI çağrı yeniden gelir: ikinci onay satırı açılır (kapı APPROVED satıra bakmaz), işleyici hiç çalışmaz", async () => {
    const first = await executeTool(tool.name, { q: "a" }, ctx);
    expect(first.status).toBe("PENDING_APPROVAL");
    // (onay verildi: approvalRead APPROVED döndürüyor; koşu yeniden kuyruğa alındı; model aynı çağrıyı yineledi)
    const second = await executeTool(tool.name, { q: "a" }, ctx);
    expect(second.status).toBe("PENDING_APPROVAL");
    expect(approvalCreate).toHaveBeenCalledTimes(2);
    expect(handler).not.toHaveBeenCalled();
  });
});

describe("ENT-01 restrictive MCP policy", () => {
  const name = "mcp_docs_read";
  const connector = { ...tool, name, description: "read", meta: { ...tool.meta, moneyTouching: false } };
  const installed = new Map([[name, connector]]);
  const owner = { tenantId: ctx.tenantId, agentId: "agent-1" };
  const rule = { toolName: name, restriction: "require-approval" };
  const policy = { version: 1, ...owner, rules: [rule] };
  const restrictions: McpRestrictions = { agentId: owner.agentId, installationId: "install-1", authorizationRevision: "rev-1", runnable: [name], policy, baseline: "inherit" };
  const configured = { ...ctx, sequential: true as const, extraTools: installed, mcpRestrictions: restrictions };
  const replay = { ...configured, replayApproved: true, replayApprovalId: "appr-1" };
  const input = { q: "example" };
  beforeEach(() => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    approvalRead.mockResolvedValue([]);
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    policy, { ...policy, rules: [] }, { ...policy, version: 2 }, { ...policy, agentId: "other" },
    { ...policy, tenantId: "other" }, { ...policy, rules: [rule, rule] },
    { ...policy, rules: [{ ...rule, restriction: "allow" }] },
    { ...policy, rules: [{ ...rule, restriction: "deny" }] },
    { ...policy, rules: [{ ...rule, toolName: "mcp_unknown" }] }, null,
  ])("agrees with core restrictions for policy %#", (value) => {
    for (const baseline of ["inherit", "deny", "require-approval"] as const) {
      expect(mcpRestriction({ ...restrictions, baseline, policy: value }, owner.tenantId, name, installed))
        .toBe(evaluate(value, { ...owner, tools: [name] }, name, baseline));
    }
  });

  it("asks separately on identical requests and never picks up an existing grant", async () => {
    for (const approvalId of ["appr-1", "appr-2"]) {
      expect(await executeTool(name, input, configured)).toMatchObject({ status: "PENDING_APPROVAL", approvalId });
    }
    expect(approvalRead).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("rechecks restrictions and binds a one-use approval to the actor, step and action", async () => {
    await executeTool(name, input, configured);
    const row = { ...approvalCreate.mock.calls[0][0].data, id: "appr-1", status: "APPROVED", decidedAt: new Date() };
    approvalRead.mockImplementation(async ({ data }: { data?: unknown }) => data ? { count: 1 } : [row]);
    const agentId = "agent-2";
    for (const change of [
      { mcpRestrictions: { ...restrictions, installationId: "install-2" } },
      { mcpRestrictions: { ...restrictions, authorizationRevision: "rev-2" } },
      { mcpRestrictions: { ...restrictions, policy: { ...policy, rules: [] } } },
      { runStepId: "other" }, { companyId: "other" }, { replayApprovalId: "other" },
      { mcpRestrictions: { ...restrictions, agentId, policy: { ...policy, agentId } } },
      { mcpRestrictions: { ...restrictions, policy: { ...policy, rules: [{ ...rule, restriction: "deny" }] } } },
    ]) expect((await executeTool(name, input, { ...replay, ...change })).replayRefused).toBe(true);
    expect((await executeTool(name, { q: "changed" }, replay)).replayRefused).toBe(true);
    expect(handler).not.toHaveBeenCalled();
    expect((await executeTool(name, input, replay)).status).toBe("COMPLETED");
    expect(handler).toHaveBeenCalledWith(input);
    row.consumedAt = new Date();
    expect((await executeTool(name, input, replay)).replayRefused).toBe(true);
    expect(handler).toHaveBeenCalledTimes(1);
    expect(approvalCreate).toHaveBeenCalledTimes(1);
  });

  it("rejects unpinned replay even after the ask rule is removed", async () => {
    const mcpRestrictions = { ...restrictions, policy: { ...policy, rules: [] } };
    const result = await executeTool(name, input, { ...replay, mcpRestrictions, replayApprovalId: undefined });
    expect(result.replayRefused).toBe(true);
    expect(approvalRead).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });

  it("preserves a mandatory ask and never interprets an empty policy as a grant", async () => {
    const mcpRestrictions = { ...restrictions, baseline: "require-approval" as const, policy: { ...policy, rules: [] } };
    expect((await executeTool(name, input, { ...configured, mcpRestrictions })).status).toBe("PENDING_APPROVAL");
    expect(handler).not.toHaveBeenCalled();
  });

  it("blocks invalid scope, mandatory denial and unavailable approval without side effects", async () => {
    for (const change of [
      { mcpRestrictions: { ...restrictions, installationId: "" } },
      { mcpRestrictions: { ...restrictions, authorizationRevision: "" } },
      { mcpRestrictions: undefined }, { mcpRestrictions: { ...restrictions, baseline: "deny" as const } },
      { mcpRestrictions: { ...restrictions, runnable: [] } }, { sequential: undefined }, { runId: undefined },
      { ...replay, replayApprovalId: undefined }, { hierarchical: "worker" as const },
    ]) expect((await executeTool(name, input, { ...configured, ...change })).status).toBe("FAILED");
    vi.stubEnv("EXACT_ACTION_APPROVAL", "false");
    expect((await executeTool(name, input, configured)).status).toBe("FAILED");
    expect(approvalCreate).not.toHaveBeenCalled();
    expect(approvalRead).not.toHaveBeenCalled();
    expect(handler).not.toHaveBeenCalled();
  });
});
