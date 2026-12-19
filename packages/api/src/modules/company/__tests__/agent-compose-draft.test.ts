import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  prisma: {
    company: { findFirst: vi.fn() },
    agent: { create: vi.fn(), update: vi.fn(), updateMany: vi.fn(), delete: vi.fn() },
    activityLog: { create: vi.fn() },
  } as any,
  tenantTx: vi.fn(),
}));
vi.mock("../../../lib/db", () => db);
vi.mock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../../../middleware/auth", () => ({ authMiddleware: vi.fn() }));
vi.mock("../../../middleware/require-permission", () => ({ requirePermission: () => vi.fn() }));
const limiters = vi.hoisted(() => [] as any[]);
vi.mock("../../../middleware/rateLimit", () => ({
  rateLimit: (o: any) => { const f = vi.fn(); limiters.push({ o, f }); return f; },
}));
vi.mock("../builder", () => ({ startBuildSession: vi.fn(), continueBuildSession: vi.fn(), confirmBuild: vi.fn(), getSession: vi.fn() }));
const composeAgent = vi.hoisted(() => vi.fn());
vi.mock("../../agent/composer", async (orig) => ({ ...(await orig<typeof import("../../agent/composer")>()), composeAgent }));
vi.mock("../../agent/registry", () => ({ getToolNames: () => ["web_search"], getTool: vi.fn(), getToolMeta: () => undefined, isMoneyTouching: () => false }));
vi.mock("../company-capacity", () => ({ assertCompanyCapacity: vi.fn() }));
vi.mock("../../billing/entitlement-ledger.service", () => ({ getEffectivePlan: vi.fn() }));

import { companyRouter } from "../router";

function route(path: string) {
  return (companyRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods.post).route.stack.at(-1).handle;
}
function paths() {
  return (companyRouter as any).stack.filter((l: any) => l.route?.methods.post).map((l: any) => l.route.path);
}
async function call(path: string, body: any, tenantId = "tenant-a") {
  const out: any = { status: 200, body: undefined, error: undefined };
  const res = { status(c: number) { out.status = c; return this; }, json(v: any) { out.body = v; return this; } };
  await route(path)({ params: { id: "company-a" }, auth: { tenantId, userId: "u1", role: "OWNER" }, body }, res, (e: any) => { out.error = e; });
  return out;
}

const LLM = { agent: { name: "Destek", role: "support_bot", systemPrompt: "Müşteri sorularını nazikçe yanıtla ve çöz.", tools: ["web_search"] },
  droppedTools: ["fake_tool"], inputTokens: 10, outputTokens: 20, provider: "anthropic", model: "m" };
const DESC = { description: "Müşteri desteği ajanı oluştur lütfen" };

beforeEach(() => {
  vi.clearAllMocks();
  db.prisma.company.findFirst.mockImplementation(async ({ where }: any) =>
    where.id === "company-a" && where.tenantId === "tenant-a" ? { id: "company-a" } : null);
  db.prisma.agent.create.mockImplementation(async ({ data }: any) => ({ id: "agent-1", ...data }));
  composeAgent.mockResolvedValue(LLM);
});

describe("compose draft/confirm", () => {
  it("draft/confirm/compose, aynı yola eşleşebilecek paramlı POST rotalarından ÖNCE eşleşir", () => {
    const posts: string[] = paths();
    const toRe = (p: string) => new RegExp("^" + p.replace(/:[^/]+/g, "[^/]+") + "$");
    for (const [url, want] of [
      ["/c1/agents/compose/draft", "/:id/agents/compose/draft"],
      ["/c1/agents/compose/confirm", "/:id/agents/compose/confirm"],
      ["/c1/agents/compose", "/:id/agents/compose"],
    ]) {
      const matching = posts.filter((p) => toRe(p).test(url));
      expect(matching[0]).toBe(want);
      for (const other of matching.filter((m) => m !== want)) {
        expect(posts.indexOf(want)).toBeLessThan(posts.indexOf(other));
      }
    }
  });

  it("confirm limiter ayrı örnek, 30/dk; draft LLM limiter'ını paylaşmaz", () => {
    const find = (prefix: string) => limiters.find((l) => l.o.keyPrefix === prefix);
    expect(find("rl:agent:compose-confirm")!.o).toMatchObject({ maxRequests: 30, windowMs: 60_000 });
    expect(find("rl:agent:compose")!.f).not.toBe(find("rl:agent:compose-confirm")!.f);
    const stack = (path: string) => (companyRouter as any).stack.find((l: any) => l.route?.path === path && l.route.methods.post).route.stack.map((x: any) => x.handle);
    expect(stack("/:id/agents/compose/confirm")).toContain(find("rl:agent:compose-confirm")!.f);
    expect(stack("/:id/agents/compose/confirm")).not.toContain(find("rl:agent:compose")!.f);
    expect(stack("/:id/agents/compose/draft")).toContain(find("rl:agent:compose")!.f);
  });

  it("taslak hiçbir satır yazmaz ve tenant ile arar", async () => {
    const r = await call("/:id/agents/compose/draft", DESC);
    expect(r.error).toBeUndefined();
    expect(r.body.draft).toEqual(LLM.agent);
    expect(r.body.droppedTools).toEqual(["fake_tool"]);
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
    expect(db.prisma.activityLog.create).not.toHaveBeenCalled();
    expect(db.prisma.company.findFirst).toHaveBeenCalledWith({ where: { id: "company-a", tenantId: "tenant-a" } });
  });

  it("only creates the reviewed draft, without a second model call", async () => {
    const d = await call("/:id/agents/compose/draft", DESC);
    const draft = { ...d.body.draft, systemPrompt: "This is the reviewed prompt." };
    const c = await call("/:id/agents/compose/confirm", { confirmed: true, draft });
    expect(c.status).toBe(201);
    expect(c.body.agent).toMatchObject(draft);
    expect(db.prisma.agent.create).toHaveBeenCalledTimes(1);
    expect(db.prisma.activityLog.create.mock.calls[0][0].data).toMatchObject({
      tenantId: "tenant-a", actor: "u1", action: "agent.compose", resource: "agent", resourceId: "agent-1" });
    expect(composeAgent).toHaveBeenCalledTimes(1);
  });

  it.each([DESC, { ...DESC, confirmed: true }])("retires one-step compose before generation", async body => {
    expect((await call("/:id/agents/compose", body)).status).toBe(410);
    expect(composeAgent).not.toHaveBeenCalled();
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
    expect(db.prisma.activityLog.create).not.toHaveBeenCalled();
  });

  it.each([
    { draft: LLM.agent },
    { confirmed: false, draft: LLM.agent },
    { confirmed: "true", draft: LLM.agent },
    { confirmed: true, action: "REJECT", draft: LLM.agent },
    { confirmed: true, draft: { ...LLM.agent, decision: "cancel" } },
    { confirmed: true, draft: { ...LLM.agent, autonomy: "AUTONOMOUS", model: "x", provider: "p", budget: 9, companyId: "evil" } },
    { confirmed: true, draft: { ...LLM.agent, ["__proto__"]: { polluted: true } } },
  ])("rejects ambiguous or unapproved drafts before any write", async body => {
    const r = await call("/:id/agents/compose/confirm", body);
    expect(r.error?.name).toBe("ZodError");
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
    expect(db.prisma.activityLog.create).not.toHaveBeenCalled();
    expect(({} as any).polluted).toBeUndefined();
  });

  it("confirm güvenilmez araç adlarını düşürür", async () => {
    const r = await call("/:id/agents/compose/confirm", { confirmed: true, draft: { ...LLM.agent, tools: ["web_search", "rm_rf"] } });
    expect(r.body.droppedTools).toEqual(["rm_rf"]);
    expect(db.prisma.agent.create.mock.calls[0][0].data.tools).toEqual(["web_search"]);
  });

  it.each(["draft", "confirm"])("yabancı tenant %s 404, yazma yok", async (k) => {
    const r = await call(`/:id/agents/compose/${k}`, k === "draft" ? DESC : { confirmed: true, draft: LLM.agent }, "tenant-b");
    expect(r.error).toMatchObject({ statusCode: 404 });
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
    expect(composeAgent).not.toHaveBeenCalled();
  });

  it.each([
    { confirmed: true, draft: { ...LLM.agent, role: "Bad Role" } },
    { confirmed: true, draft: { ...LLM.agent, systemPrompt: "kısa" } },
    { confirmed: true, draft: { ...LLM.agent, tools: Array(21).fill("web_search") } },
    { confirmed: true, draft: null },
    {},
  ])("geçersiz taslak ZodError (400 hata işleyicisi), yazma yok", async (body) => {
    const r = await call("/:id/agents/compose/confirm", body);
    expect(r.error?.name).toBe("ZodError");
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
    expect(db.prisma.activityLog.create).not.toHaveBeenCalled();
  });

  it("kısa açıklama taslakta ZodError; LLM 402 yayılır ve yazma yok", async () => {
    expect((await call("/:id/agents/compose/draft", { description: "kısa" })).error?.name).toBe("ZodError");
    composeAgent.mockRejectedValueOnce(Object.assign(new Error("quota"), { statusCode: 402 }));
    const r = await call("/:id/agents/compose/draft", DESC);
    expect(r.error).toMatchObject({ statusCode: 402 });
    expect(db.prisma.agent.create).not.toHaveBeenCalled();
  });
});
