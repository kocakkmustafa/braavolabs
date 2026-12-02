/**
 * BRA-217 route level: agent create and composer confirm, through the real router and the REAL tool registry.
 * A refusal must leave no agent row and no audit row.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  prisma: {
    company: { findFirst: vi.fn() },
    agent: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), delete: vi.fn() },
    activityLog: { create: vi.fn() },
    tenant: { findUnique: vi.fn() },
  } as any,
  tenantTx: vi.fn(),
}));
const billing = vi.hoisted(() => ({ plan: vi.fn() }));
vi.mock("../../../lib/db", () => db);
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: vi.fn() }));
vi.mock("../../../middleware/require-permission", () => ({ requirePermission: () => vi.fn() }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => vi.fn() }));
vi.mock("../builder", () => ({ startBuildSession: vi.fn(), continueBuildSession: vi.fn(), confirmBuild: vi.fn(), getSession: vi.fn() }));
vi.mock("../company-capacity", () => ({ assertCompanyCapacity: vi.fn() }));
vi.mock("../../billing/entitlement-ledger.service", () => ({ getEffectivePlan: billing.plan }));

import { companyRouter } from "../router";
import { classifyTool } from "../../agent/tool-policy";
import { getToolNames } from "../../agent/registry";

const ELEVATED = getToolNames().find((n) => classifyTool(n) === "elevated")!;
const PAID = getToolNames().find((n) => classifyTool(n) === "paid")!;
const OPEN = getToolNames().find((n) => classifyTool(n) === "open")!;

function route(path: string) {
  return (companyRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods.post).route.stack.at(-1).handle;
}
async function call(path: string, body: any, role: string) {
  const out: any = { status: 200, body: undefined, error: undefined };
  const res = { status(c: number) { out.status = c; return this; }, json(v: any) { out.body = v; return this; } };
  await route(path)({ params: { id: "company-a" }, auth: { tenantId: "tenant-a", userId: "u1", role }, body }, res, (e: any) => { out.error = e; });
  return out;
}
const AGENT = { name: "Destek", role: "support_bot", systemPrompt: "Müşteri sorularını nazikçe yanıtla ve çöz." };

beforeEach(() => {
  vi.clearAllMocks();
  billing.plan.mockResolvedValue("TEAM");
  db.prisma.tenant.findUnique.mockResolvedValue({ plan: "TEAM" });
  db.prisma.company.findFirst.mockResolvedValue({ id: "company-a" });
  db.prisma.agent.create.mockImplementation(async ({ data }: any) => ({ id: "agent-1", ...data }));
});

describe("POST /:id/agents", () => {
  it("MEMBER + elevated tool -> 403, no agent row, no audit row", async () => {
    const r = await call("/:id/agents", { ...AGENT, tools: [OPEN, ELEVATED] }, "MEMBER");
    expect(r.error).toMatchObject({ statusCode: 403 });
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
    expect(db.prisma.activityLog.create).not.toHaveBeenCalled();
  });

  it("any role + paid tool -> 403 (paid is off until BRA-214); unknown tool -> 400", async () => {
    expect((await call("/:id/agents", { ...AGENT, tools: [PAID] }, "OWNER")).error).toMatchObject({ statusCode: 403 });
    expect((await call("/:id/agents", { ...AGENT, tools: ["ghost_tool"] }, "OWNER")).error).toMatchObject({ statusCode: 400 });
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
  });

  it("ADMIN on a TEAM plan + elevated tool -> created; INDIVIDUAL plan -> 403", async () => {
    const ok = await call("/:id/agents", { ...AGENT, tools: [ELEVATED] }, "ADMIN");
    expect(ok.status).toBe(201);
    expect(db.prisma.agent.create.mock.calls[0][0].data.tools).toEqual([ELEVATED]);
    billing.plan.mockResolvedValue("INDIVIDUAL");
    expect((await call("/:id/agents", { ...AGENT, tools: [ELEVATED] }, "ADMIN")).error).toMatchObject({ statusCode: 403 });
    expect(db.prisma.agent.create).toHaveBeenCalledTimes(1);
  });

  it("MEMBER + open tools only -> created (members keep creating normal agents)", async () => {
    const r = await call("/:id/agents", { ...AGENT, tools: [OPEN] }, "MEMBER");
    expect(r.status).toBe(201);
    expect(db.prisma.agent.create.mock.calls[0][0].data.tools).toEqual([OPEN]);
  });

  it("a malformed name never reaches the database", async () => {
    const r = await call("/:id/agents", { ...AGENT, tools: ["__proto__"] }, "OWNER");
    expect(r.error).toMatchObject({ statusCode: 400 });
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
  });
});

describe("POST /:id/agents/compose/confirm (model-chosen list)", () => {
  it("a MEMBER's confirm drops the elevated tool, stores the rest and reports it", async () => {
    const r = await call("/:id/agents/compose/confirm", { draft: { ...AGENT, tools: [OPEN, ELEVATED] } }, "MEMBER");
    expect(r.error).toBeUndefined();
    expect(r.body.droppedTools).toContain(ELEVATED);
    expect(db.prisma.agent.create.mock.calls[0][0].data.tools).toEqual([OPEN]);
  });

  it("an ADMIN on a TEAM plan keeps it", async () => {
    const r = await call("/:id/agents/compose/confirm", { draft: { ...AGENT, tools: [OPEN, ELEVATED] } }, "ADMIN");
    expect(r.body.droppedTools ?? []).not.toContain(ELEVATED);
    expect(db.prisma.agent.create.mock.calls[0][0].data.tools).toEqual([OPEN, ELEVATED]);
  });
});
