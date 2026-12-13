/**
 * BRA-217 follow-ups: runtime re-validation of stored tools, transaction-scoped plan lookup, rollback refusal
 * message, name-leak pin, and the "draft only" pin for email_send / social_create_post.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tenantFind: vi.fn(),
  plan: vi.fn(),
  draftCreate: vi.fn(),
}));
vi.mock("../../../lib/db", () => ({
  prisma: { tenant: { findUnique: h.tenantFind }, draft: { create: h.draftCreate } },
  tenantTx: vi.fn(),
}));
vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../billing/entitlement-ledger.service", () => ({ getEffectivePlan: h.plan }));

import { getTool, getToolNames } from "../registry";
import { classifyTool, filterRunnableAgentTools, guardAgentTools, resolveToolPlan } from "../tool-policy";
import { rollbackToVersion } from "../version-control";

const byTier = (t: "open" | "elevated" | "paid") => getToolNames().find((n) => classifyTool(n) === t)!;
const OPEN = byTier("open");
const ELEVATED = byTier("elevated");
const PAID = byTier("paid");

beforeEach(() => {
  vi.clearAllMocks();
  h.tenantFind.mockResolvedValue({ plan: "TEAM" });
  h.plan.mockResolvedValue("TEAM");
});

describe("(a) runtime filter of stored agent tools", () => {
  it("a stored elevated tool is dropped when the run starter may not assign elevated tools", async () => {
    const r = await filterRunnableAgentTools({ tenantId: "t", role: "MEMBER", stored: [OPEN, ELEVATED] });
    expect(r.runnable).toEqual([OPEN]);
    expect(r.dropped).toEqual([ELEVATED]);
  });
  it("an ADMIN starter keeps the elevated tool on a plan that allows it", async () => {
    const r = await filterRunnableAgentTools({ tenantId: "t", role: "ADMIN", stored: [OPEN, ELEVATED] });
    expect(r.runnable).toEqual([OPEN, ELEVATED]);
  });
  it("the effective plan decides: MANUAL_REVIEW drops elevated even for ADMIN", async () => {
    h.plan.mockResolvedValue("MANUAL_REVIEW");
    const r = await filterRunnableAgentTools({ tenantId: "t", role: "ADMIN", stored: [OPEN, ELEVATED] });
    expect(r.runnable).toEqual([OPEN]);
  });
  it("a paid tool always drops, for every role", async () => {
    for (const role of ["OWNER", "ADMIN", "MEMBER"]) {
      const r = await filterRunnableAgentTools({ tenantId: "t", role, stored: [PAID, OPEN] });
      expect(r.runnable).toEqual([OPEN]);
      expect(r.dropped).toEqual([PAID]);
    }
  });
  it("unknown / malformed stored names drop; an unreadable plan fails closed to open tools only", async () => {
    h.plan.mockRejectedValue(new Error("db down"));
    const r = await filterRunnableAgentTools({ tenantId: "t", role: "OWNER", stored: ["ghost_tool", OPEN, ELEVATED, 7 as any] });
    expect(r.runnable).toEqual([OPEN]);
  });
  it("an all-open list never reads the plan", async () => {
    await filterRunnableAgentTools({ tenantId: "t", role: "MEMBER", stored: [OPEN] });
    expect(h.plan).not.toHaveBeenCalled();
    expect(h.tenantFind).not.toHaveBeenCalled();
  });
  it("a non-list stored value yields no tools", async () => {
    const r = await filterRunnableAgentTools({ tenantId: "t", role: "OWNER", stored: null });
    expect(r.runnable).toEqual([]);
  });
});

describe("(d) plan lookup uses the transaction client", () => {
  it("resolveToolPlan(tx) reads tenant through tx and never the global client", async () => {
    const tx = { tenant: { findUnique: vi.fn(async () => ({ plan: "TEAM" })) }, entitlementEvent: {} } as any;
    await resolveToolPlan("t", tx);
    expect(tx.tenant.findUnique).toHaveBeenCalledTimes(1);
    expect(h.tenantFind).not.toHaveBeenCalled();
    expect(h.plan).toHaveBeenCalledWith("t", "TEAM", { client: tx });
  });
  it("guardAgentTools with db: the elevated-tool plan check does not touch the global client", async () => {
    const tx = { tenant: { findUnique: vi.fn(async () => ({ plan: "TEAM" })) }, entitlementEvent: {} } as any;
    await guardAgentTools({ tenantId: "t", role: "ADMIN", requested: [ELEVATED], where: "test", db: tx });
    expect(tx.tenant.findUnique).toHaveBeenCalledTimes(1);
    expect(h.tenantFind).not.toHaveBeenCalled();
  });
  it("rollbackToVersion passes its transaction to the plan lookup", async () => {
    const tx = {
      tenant: { findUnique: vi.fn(async () => ({ plan: "TEAM" })) },
      entitlementEvent: {},
      agentVersion: {
        findUnique: vi.fn(async () => ({ snapshot: { name: "a", role: "r", systemPrompt: "p", tools: [ELEVATED], model: "m", maxTokens: 1, autonomy: "x" } })),
        findFirst: vi.fn(async () => null),
        create: vi.fn(async () => ({})),
      },
      agent: { findUnique: vi.fn(async () => ({ tools: [] })), update: vi.fn(async () => ({})) },
    } as any;
    await rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "ADMIN" });
    expect(tx.tenant.findUnique).toHaveBeenCalled();
    expect(h.tenantFind).not.toHaveBeenCalled();
  });
});

describe("(b) rollback refusal is explained, never loosened", () => {
  const snapTx = (tools: unknown) => ({
    agentVersion: {
      findUnique: vi.fn(async () => ({ snapshot: { name: "a", role: "r", systemPrompt: "p", tools, model: "m", maxTokens: 1, autonomy: "x" } })),
      findFirst: vi.fn(async () => null),
      create: vi.fn(),
    },
    agent: { update: vi.fn() },
  }) as any;
  it("a MEMBER restoring an elevated tool gets 403 with a rollback-specific message and the same code", async () => {
    const tx = snapTx([ELEVATED]);
    const err: any = await rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "MEMBER" }).catch((e) => e);
    expect(err.statusCode).toBe(403);
    expect(err.code).toBe("AGENT_TOOLS_ROLE");
    expect(err.message).toMatch(/version/i);
    expect(err.message).not.toContain(ELEVATED);
    expect(tx.agent.update).not.toHaveBeenCalled();
  });
});

describe("(c) refusal messages never carry the tool name", () => {
  it("unknown, role and plan refusals are name-free", async () => {
    const msgs: string[] = [];
    const grab = (p: Promise<unknown>) => p.catch((e) => { msgs.push(e.message); });
    await grab(guardAgentTools({ tenantId: "t", role: "ADMIN", requested: ["ghost_tool"], where: "t" }));
    await grab(guardAgentTools({ tenantId: "t", role: "MEMBER", requested: [ELEVATED], where: "t" }));
    await grab(guardAgentTools({ tenantId: "t", role: "ADMIN", requested: [PAID], where: "t" }));
    expect(msgs).toHaveLength(3);
    for (const m of msgs) {
      expect(m).not.toContain("ghost_tool");
      expect(m).not.toContain(ELEVATED);
      expect(m).not.toContain(PAID);
    }
  });
});

describe("(e) email_send / social_create_post only produce drafts", () => {
  beforeEach(() => { h.draftCreate.mockResolvedValue({ id: "d1", status: "PENDING" }); });
  it("email_send never creates an already-approved draft, even with mode=send (a human approves, then it is sent)", async () => {
    await getTool("email_send")!.handler({ companyId: "c", to: "a@b.co", subject: "s", body: "b", mode: "send" } as any, {} as any);
    expect(h.draftCreate).toHaveBeenCalledTimes(1);
    expect(h.draftCreate.mock.calls[0][0].data.status).toBe("PENDING");
  });
  it("social_create_post creates a PENDING draft only", async () => {
    await getTool("social_create_post")!.handler({ companyId: "c", platform: "linkedin", content: "x" } as any, {} as any);
    expect(h.draftCreate).toHaveBeenCalledTimes(1);
    expect(h.draftCreate.mock.calls[0][0].data.status).toBe("PENDING");
  });
});
