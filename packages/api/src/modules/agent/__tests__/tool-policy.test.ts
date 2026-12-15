/**
 * BRA-217: the agent tool policy. The role bar is READ from PRIVILEGED_ACTIONS (never hard-coded), so moving the
 * bar to OWNER in lib/rbac.ts keeps these tests meaningful instead of turning them red for the wrong reason.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  plan: vi.fn(),
  tenantFind: vi.fn(),
  connectors: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({ prisma: { tenant: { findUnique: h.tenantFind } }, tenantTx: vi.fn() }));
vi.mock("../../billing/entitlement-ledger.service", () => ({ getEffectivePlan: h.plan }));
vi.mock("../../marketplace/dynamic-tools", () => ({ listConnectorToolsForTenant: h.connectors }));

import { PRIVILEGED_ACTIONS, ROLE_RANK, roleCan } from "../../../lib/rbac";
import { getToolNames } from "../registry";
import { TOOL_NAME_PATTERN, TOOL_TIERS_BY_PLAN } from "../tool-policy-config";
import {
  assertSystemToolsRegistered, classifyTool, evaluateAgentTools, filterAgentTools, guardAgentTools,
  planAllowsTier, resolveToolPlan, roleMayAssignElevated,
} from "../tool-policy";

const ROLES = Object.keys(ROLE_RANK);
const PLANS = Object.keys(TOOL_TIERS_BY_PLAN);
const BAR = PRIVILEGED_ACTIONS["agent:assign-elevated-tool"];

function byTier(tier: "open" | "elevated" | "paid"): string {
  const name = getToolNames().find((n) => classifyTool(n) === tier);
  if (!name) throw new Error(`no registered tool of tier ${tier}`);
  return name;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.tenantFind.mockResolvedValue({ plan: "TEAM" });
  h.plan.mockResolvedValue("TEAM");
});

describe("registry inventory", () => {
  it("every registered tool classifies and matches the name pattern (a new tool cannot slip past the policy)", () => {
    for (const name of getToolNames()) {
      expect(TOOL_NAME_PATTERN.test(name), name).toBe(true);
      expect(classifyTool(name), name).not.toBeNull();
    }
  });

  it("known money / external / outbound tools are elevated, paid-provider tools are paid", () => {
    for (const n of ["email_send_sequence", "ad_spend", "create_pull_request", "make_outbound_call", "external_control"]) {
      expect(classifyTool(n), n).toBe("elevated");
    }
    for (const n of ["generate_image", "generate_video", "text_to_speech", "web_research_deep"]) {
      expect(classifyTool(n), n).toBe("paid");
    }
  });

  it("the lazily registered `delegate` is a known open tool; unknown and prototype names do not classify", () => {
    expect(classifyTool("delegate")).toBe("open");
    for (const n of ["nope", "constructor", "__proto__", "toString", "hasOwnProperty", ""]) {
      expect(classifyTool(n), n).toBeNull();
    }
  });
});

describe("tier table (a tool changing tier must be a visible, reviewed edit here)", () => {
  const ELEVATED_SET = ["ad_spend", "create_pull_request", "email_send", "email_send_sequence", "external_control", "make_outbound_call", "social_create_post"];
  const PAID_SET = ["generate_image", "generate_video", "text_to_speech", "web_research_deep"];
  it("every registered tool has exactly the pinned tier", () => {
    for (const n of getToolNames()) {
      const want = ELEVATED_SET.includes(n) ? "elevated" : PAID_SET.includes(n) ? "paid" : "open";
      expect(classifyTool(n), n).toBe(want);
    }
  });

  it("every rule branch of classifyTool, with synthetic meta (no registered tool depends on some of them)", () => {
    const m = (meta: Record<string, unknown> | undefined) => new Map<string, any>([["mcp_x_t", meta]]);
    const tier = (meta: Record<string, unknown> | undefined) => classifyTool("mcp_x_t", m(meta));
    expect(tier({ paidExternalCall: true })).toBe("paid");
    expect(tier({ moneyTouching: true })).toBe("elevated");
    expect(tier({ externalControl: true })).toBe("elevated");
    expect(tier({ alwaysRequiresApproval: true })).toBe("elevated");
    expect(tier({ riskLevel: "high" })).toBe("elevated");
    expect(tier({ requiresApproval: true, riskLevel: "high", moneyTouching: true })).toBe("elevated");
    expect(tier({ riskLevel: "low", moneyTouching: false })).toBe("open");
    expect(tier({ requiresApproval: true, riskLevel: "medium", moneyTouching: false })).toBe("open");
    expect(tier(undefined)).toBe("elevated"); // a connector tool without a derived meta is unknown territory
  });
});

describe("connector (mcp_) tools are per-tenant names", () => {
  const meta = (m: Record<string, unknown>) => new Map<string, any>([["mcp_github_Create-Issue", m]]);
  const ctx = { role: "OWNER", plan: "TEAM" };

  it("a name in the tenant's connector map is accepted (upper case and '-' are legal in the remote part)", () => {
    const r = evaluateAgentTools(["mcp_github_Create-Issue"], { ...ctx, connectorTools: meta({ riskLevel: "low", moneyTouching: false }) });
    expect(r.accepted).toEqual(["mcp_github_Create-Issue"]);
  });

  it("the longest name the manifest contracts allow (62-char slug + 80-char remote name = 147 chars) is accepted; one more is malformed", () => {
    const longest = `mcp_${"s".repeat(62)}_${"T".repeat(80)}`;
    expect(longest).toHaveLength(147);
    const c = new Map<string, any>([[longest, { riskLevel: "low", moneyTouching: false }]]);
    expect(evaluateAgentTools([longest], { ...ctx, connectorTools: c }).accepted).toEqual([longest]);
    const tooLong = `${longest}x`;
    const c2 = new Map<string, any>([[tooLong, { riskLevel: "low", moneyTouching: false }]]);
    expect(evaluateAgentTools([tooLong], { ...ctx, connectorTools: c2 }).rejected[0].reason).not.toBe(undefined);
    expect(evaluateAgentTools([tooLong], { ...ctx, connectorTools: c2 }).accepted).toEqual([]);
  });

  it("an mcp_ name the tenant does not have is unknown (400), with or without a map", () => {
    expect(evaluateAgentTools(["mcp_github_Create-Issue"], ctx).rejected[0].reason).toBe("unknown");
    expect(evaluateAgentTools(["mcp_other_x"], { ...ctx, connectorTools: meta({}) }).rejected[0].reason).toBe("unknown");
  });

  it("a high-risk connector tool needs the elevated bar: MEMBER refused, ADMIN on TEAM accepted", () => {
    const c = meta({ requiresApproval: true, riskLevel: "high", moneyTouching: false });
    expect(evaluateAgentTools(["mcp_github_Create-Issue"], { role: "MEMBER", plan: "TEAM", connectorTools: c }).rejected[0].reason).toBe("role");
    expect(evaluateAgentTools(["mcp_github_Create-Issue"], { role: "ADMIN", plan: "TEAM", connectorTools: c }).ok).toBe(true);
  });

  it("a name already on the agent passes even when the connector is gone (delta)", () => {
    const r = evaluateAgentTools(["mcp_github_Create-Issue"], { role: "MEMBER", plan: "MANUAL_REVIEW", previous: ["mcp_github_Create-Issue"] });
    expect(r.accepted).toEqual(["mcp_github_Create-Issue"]);
  });

  it("guardAgentTools resolves the tenant's connectors; an unreadable lookup refuses (fail-closed)", async () => {
    h.connectors.mockResolvedValue([{ name: "mcp_github_Create-Issue", meta: { riskLevel: "low", moneyTouching: false } }]);
    await expect(guardAgentTools({ tenantId: "t", role: "MEMBER", requested: ["mcp_github_Create-Issue"], where: "x" }))
      .resolves.toEqual(["mcp_github_Create-Issue"]);
    expect(h.connectors).toHaveBeenCalledWith("t");
    h.connectors.mockRejectedValue(new Error("db down"));
    await expect(guardAgentTools({ tenantId: "t", role: "OWNER", requested: ["mcp_github_Create-Issue"], where: "x" }))
      .rejects.toMatchObject({ statusCode: 400 });
  });

  it("the connector lookup is not made for static names or for names already on the agent", async () => {
    await guardAgentTools({ tenantId: "t", role: "MEMBER", requested: ["delegate"], where: "x" });
    await guardAgentTools({ tenantId: "t", role: "MEMBER", requested: ["mcp_a_b"], previous: ["mcp_a_b"], where: "x" });
    expect(h.connectors).not.toHaveBeenCalled();
  });
});

describe("shape and registry", () => {
  const ctx = { role: "OWNER", plan: "TEAM" };
  it.each([
    ["non-array", "web_search"], ["null", null], ["object", { a: 1 }],
  ])("a %s tool list is refused", (_n, v) => {
    expect(evaluateAgentTools(v, ctx).ok).toBe(false);
  });

  it.each([
    ["empty", ""], ["upper case", "Web_Search"], ["space", "web search"], ["dash", "web-search"],
    ["path", "../x"], ["too long", "a".repeat(65)], ["proto", "__proto__"], ["unknown", "no_such_tool"],
    ["number", 7], ["object", { name: "x" }], ["null", null],
  ])("a %s name is refused, never silently dropped", (_n, v) => {
    const r = evaluateAgentTools(["delegate", v], ctx);
    expect(r.ok).toBe(false);
    expect(r.rejected).toHaveLength(1);
  });

  it("more than the cap is malformed", () => {
    expect(evaluateAgentTools(Array.from({ length: 201 }, (_, i) => `t${i}`), ctx).ok).toBe(false);
  });

  it("dedups and keeps request order", () => {
    expect(evaluateAgentTools(["delegate", "delegate"], ctx).accepted).toEqual(["delegate"]);
  });
});

describe("role x plan x tier matrix (bar read from PRIVILEGED_ACTIONS)", () => {
  for (const tier of ["open", "elevated", "paid"] as const) {
    for (const role of ROLES) {
      for (const plan of PLANS) {
        const roleOk = tier === "open" || roleCan(role as any, "agent:assign-elevated-tool");
        const planOk = TOOL_TIERS_BY_PLAN[plan as keyof typeof TOOL_TIERS_BY_PLAN][tier];
        it(`${tier} tool, role ${role}, plan ${plan} -> ${roleOk && planOk ? "accepted" : "refused"}`, () => {
          const r = evaluateAgentTools([byTier(tier)], { role, plan });
          expect(r.ok).toBe(roleOk && planOk);
          if (!r.ok) expect(r.rejected[0].reason).toBe(!roleOk ? "role" : "plan");
        });
      }
    }
  }

  it("the bar itself: roles below it cannot assign, roles at or above can", () => {
    for (const role of ROLES) {
      expect(roleMayAssignElevated(role)).toBe(ROLE_RANK[role as keyof typeof ROLE_RANK] >= ROLE_RANK[BAR]);
    }
    expect(roleMayAssignElevated("nobody")).toBe(false);
    expect(roleMayAssignElevated(undefined as any)).toBe(false);
  });

  it("no plan difference between the paid plans (Orchestration K2: it would be a pricing decision): INDIVIDUAL row = TEAM row", () => {
    expect(TOOL_TIERS_BY_PLAN.INDIVIDUAL).toEqual(TOOL_TIERS_BY_PLAN.TEAM);
    expect(planAllowsTier("INDIVIDUAL", "elevated")).toBe(true);
    expect(planAllowsTier("MANUAL_REVIEW", "elevated")).toBe(false);
  });

  it("paid tools are off in every plan until BRA-214(b)", () => {
    for (const plan of PLANS) expect(planAllowsTier(plan, "paid")).toBe(false);
  });

  it("an unknown plan gets open tools only (fail-closed)", () => {
    expect(planAllowsTier("ENTERPRISE_PLUS", "elevated")).toBe(false);
    expect(planAllowsTier("ENTERPRISE_PLUS", "open")).toBe(true);
    expect(planAllowsTier(undefined as any, "elevated")).toBe(false);
  });
});

describe("delta rule", () => {
  it("a name already on the agent passes for a role that could not add it; a NEW elevated name does not", () => {
    const el = byTier("elevated");
    const member = { role: "MEMBER", plan: "MANUAL_REVIEW" };
    expect(evaluateAgentTools([el, "delegate"], { ...member, previous: [el] }).accepted).toEqual([el, "delegate"]);
    expect(evaluateAgentTools([el], { ...member, previous: [] }).ok).toBe(false);
    expect(evaluateAgentTools([el], member).ok).toBe(false);
  });

  it("a legacy / malformed name that is already stored is kept, a new malformed one is refused", () => {
    const r = evaluateAgentTools(["Legacy Name", "Other Bad"], { role: "MEMBER", plan: "TEAM", previous: ["Legacy Name"] });
    expect(r.accepted).toEqual(["Legacy Name"]);
    expect(r.rejected.map((x) => x.name)).toEqual(["Other Bad"]);
  });
});

describe("guardAgentTools / filterAgentTools / resolveToolPlan", () => {
  const el = () => byTier("elevated");

  it("open tools need no plan lookup", async () => {
    await expect(guardAgentTools({ tenantId: "t", role: "MEMBER", requested: ["delegate"], where: "x" })).resolves.toEqual(["delegate"]);
    expect(h.plan).not.toHaveBeenCalled();
  });

  it("malformed / unknown -> 400 AGENT_TOOLS_INVALID; role -> 403 AGENT_TOOLS_ROLE; plan -> 403 AGENT_TOOLS_PLAN", async () => {
    await expect(guardAgentTools({ tenantId: "t", role: "OWNER", requested: ["nope"], where: "x" }))
      .rejects.toMatchObject({ statusCode: 400, code: "AGENT_TOOLS_INVALID" });
    await expect(guardAgentTools({ tenantId: "t", role: "MEMBER", requested: [el()], where: "x" }))
      .rejects.toMatchObject({ statusCode: 403, code: "AGENT_TOOLS_ROLE" });
    h.plan.mockResolvedValue("MANUAL_REVIEW");
    await expect(guardAgentTools({ tenantId: "t", role: "OWNER", requested: [el()], where: "x" }))
      .rejects.toMatchObject({ statusCode: 403, code: "AGENT_TOOLS_PLAN" });
  });

  it("the error message never names the tool (status / code still differ by reason: accepted, see PR)", async () => {
    const err: any = await guardAgentTools({ tenantId: "t", role: "MEMBER", requested: [el()], where: "x" }).catch((e) => e);
    expect(String(err.message)).not.toContain(el());
  });

  it("an owner on a plan that allows elevated tools gets them; paid is still refused", async () => {
    await expect(guardAgentTools({ tenantId: "t", role: "OWNER", requested: [el()], where: "x" })).resolves.toEqual([el()]);
    await expect(guardAgentTools({ tenantId: "t", role: "OWNER", requested: [byTier("paid")], where: "x" }))
      .rejects.toMatchObject({ statusCode: 403, code: "AGENT_TOOLS_PLAN" });
  });

  it("an unreadable plan is MANUAL_REVIEW: even an OWNER cannot add an elevated tool", async () => {
    h.plan.mockRejectedValue(new Error("db down"));
    await expect(resolveToolPlan("t")).resolves.toBe("MANUAL_REVIEW");
    await expect(guardAgentTools({ tenantId: "t", role: "OWNER", requested: [el()], where: "x" }))
      .rejects.toMatchObject({ statusCode: 403 });
  });

  it("filterAgentTools (model-chosen lists) drops what the actor may not assign and reports it", async () => {
    const r = await filterAgentTools({ tenantId: "t", role: "MEMBER", requested: ["delegate", el(), "nope"], where: "x" });
    expect(r.accepted).toEqual(["delegate"]);
    expect(r.dropped.sort()).toEqual([el(), "nope"].sort());
  });

  it("assertSystemToolsRegistered passes registered names (deduped) and throws a 500 on a miss", () => {
    expect(assertSystemToolsRegistered(["delegate", "delegate"], "t")).toEqual(["delegate"]);
    expect(() => assertSystemToolsRegistered(["delegate", "ghost_tool"], "t")).toThrow(expect.objectContaining({ statusCode: 500 }));
  });
});
