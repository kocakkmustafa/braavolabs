/**
 * BRA-261 — "edit with natural language" tool adding, END TO END on a real Postgres: the real company router handlers
 * (preview + apply), the real tool policy (registry, role, plan) and the real agent update with history.
 * Before the fix a phrase like "add LinkedIn posting tool" was turned into the invented name post_to_linkedin; the
 * preview showed it, and "apply" then refused the WHOLE edit with 400 AGENT_TOOLS_INVALID (the model / prompt change
 * of the same instruction was lost). Now: only registered names are proposed, what cannot be added is dropped and
 * reported (droppedTools), the rest of the instruction is applied.
 * Skips unless TEST_DATABASE_URL is set.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}

d("NL-edit tool adding (BRA-261), real Postgres + real router + real tool policy", () => {
  let db: PrismaClient;
  let seed: Seed;
  let agentId: string;
  let preview: Handler;
  let apply: Handler;
  const BASE_TOOLS = ["web_search"];

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "nledit"); // plan INDIVIDUAL: open + elevated tools, no paid tools
    agentId = randomUUID();
    await db.agent.create({
      data: { id: agentId, companyId: seed.companyId, name: "Writer", role: "writer", systemPrompt: "base prompt", model: "claude-haiku-5-5", tools: BASE_TOOLS, autonomy: "AUTONOMOUS" },
    });
    const { companyRouter } = await import("../../modules/company/router");
    preview = getHandler(companyRouter as Router, "post", "/:companyId/agents/:agentId/nl-edit");
    apply = getHandler(companyRouter as Router, "post", "/:companyId/agents/:agentId/nl-edit/apply");
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });

  async function call(handler: Handler, role: string, body: unknown) {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const userId = randomUUID();
    const res = { statusCode: 200, body: undefined as any, status(c: number) { this.statusCode = c; return this; }, json(p: unknown) { this.body = p; return this; } };
    let err: any;
    await runWithTenant(seed.tenantId, async () => {
      await handler({ params: { id: seed.companyId, companyId: seed.companyId, agentId }, body, query: {}, auth: { tenantId: seed.tenantId, userId, role } }, res, (e?: unknown) => { err = e; });
    });
    return { res, err };
  }
  const agentRow = () => db.agent.findUniqueOrThrow({ where: { id: agentId, company: { tenantId: seed.tenantId } } });
  const reset = () => db.agent.update({ where: { id: agentId, company: { tenantId: seed.tenantId } }, data: { name: "Writer", systemPrompt: "base prompt", model: "claude-haiku-5-5", tools: BASE_TOOLS } });

  it("requires approval before writing agents, versions or audit entries", async () => {
    const { companyRouter } = await import("../../modules/company/router");
    const confirm = getHandler(companyRouter as Router, "post", "/:id/agents/compose/confirm");
    const draft = { name: "Reviewer", role: "reviewer", systemPrompt: "Use only the approved instructions.", tools: [] };
    const updatedConfig = { ...draft, role: "writer", model: "claude-haiku-5-5", temperature: 0.7, maxTokens: 4096 };
    const snapshot = async () => ({
      agents: await db.agent.findMany({ where: { companyId: seed.companyId, company: { tenantId: seed.tenantId } } }),
      versions: await db.agentVersion.count({ where: { agent: { company: { tenantId: seed.tenantId } } } }),
      audit: await db.activityLog.count({ where: { tenantId: seed.tenantId } }),
    });
    const before = await snapshot();
    for (const decision of [{}, { confirmed: false }, { confirmed: "true" }, { confirmed: false, action: "REJECT" },
      { confirmed: true, action: "REJECT" }, { confirmed: true, cancelled: true }]) {
      expect((await call(confirm, "OWNER", { draft, ...decision })).err?.name).toBe("ZodError");
      expect((await call(apply, "OWNER", { updatedConfig, ...decision })).err?.name).toBe("ZodError");
    }
    expect((await call(apply, "OWNER", { confirmed: true, updatedConfig: { ...updatedConfig, approved: false } })).err?.name).toBe("ZodError");
    expect(await snapshot()).toEqual(before);
    const created = await call(confirm, "OWNER", { confirmed: true, draft });
    expect(created.err).toBeUndefined();
    expect((await snapshot()).agents).toContainEqual(expect.objectContaining({ ...draft, id: created.res.body.agent.id }));
    expect((await call(apply, "OWNER", { confirmed: true, updatedConfig })).err).toBeUndefined();
    expect((await agentRow()).systemPrompt).toBe(draft.systemPrompt);
    await reset();
  });

  /** Preview and explicitly approve the returned config. */
  async function previewThenApply(role: string, instruction: string) {
    await reset();
    const p = await call(preview, role, { instruction });
    expect(p.err).toBeUndefined();
    const a = await call(apply, role, { confirmed: true, updatedConfig: p.res.body.preview.updatedConfig });
    return { p: p.res.body, a };
  }

  it("OWNER: 'add linkedin posting tool and use sonnet' -> the registered tool + the model are saved (before the fix: preview ok, apply 400)", async () => {
    const { p, a } = await previewThenApply("OWNER", "add linkedin posting tool and use sonnet");
    expect(p.preview.updatedConfig.tools).toEqual(["web_search", "social_create_post"]);
    expect(p.droppedTools).toEqual([]);
    expect(a.err).toBeUndefined();
    const row = await agentRow();
    expect(row.model).toBe("claude-sonnet-5-5");
    expect(row.tools).toEqual(["web_search", "social_create_post"]);
  });

  it("an unavailable tool + a prompt change: the prompt IS saved, the tool is reported, nothing 400s", async () => {
    const { p, a } = await previewThenApply("OWNER", "add sentiment analysis tool and make the tone more formal");
    expect(p.droppedTools).toEqual(["sentiment_analysis"]);
    expect(p.preview.summary).toMatch(/Not added.*sentiment_analysis/);
    expect(a.err).toBeUndefined();
    const row = await agentRow();
    expect(row.systemPrompt).toMatch(/formal/i);
    expect(row.tools).toEqual(BASE_TOOLS); // no invented tool was written
  });

  it("only an unavailable tool: preview has no change, apply of that (empty) edit still works, nothing is written to the tools", async () => {
    const { p, a } = await previewThenApply("OWNER", "add translation tool");
    expect(p.preview.changes).toEqual([]);
    expect(p.droppedTools).toEqual(["translation"]);
    expect(a.err).toBeUndefined();
    expect((await agentRow()).tools).toEqual(BASE_TOOLS);
  });

  it("MEMBER: an elevated tool (email send sequence) is dropped in the PREVIEW (role), the model change of the same instruction is saved; OWNER gets the same tool", async () => {
    const m = await previewThenApply("MEMBER", "add email send sequence tool and use sonnet");
    expect(m.p.droppedTools).toEqual(["email_send_sequence"]);
    expect(m.p.preview.updatedConfig.tools).toEqual(BASE_TOOLS);
    expect(m.a.err).toBeUndefined();
    const memberRow = await agentRow();
    expect(memberRow.model).toBe("claude-sonnet-5-5");
    expect(memberRow.tools).toEqual(BASE_TOOLS);

    const o = await previewThenApply("OWNER", "add email send sequence tool and use sonnet");
    expect(o.p.droppedTools).toEqual([]);
    expect(o.a.err).toBeUndefined();
    expect((await agentRow()).tools).toEqual(["web_search", "email_send_sequence"]);
  });

  it("a tenant WITHOUT a paid plan (MANUAL_REVIEW): even an OWNER's preview drops the elevated tool (plan), the rest of the instruction is applied", async () => {
    await db.tenant.update({ where: { id: seed.tenantId }, data: { plan: "MANUAL_REVIEW" } });
    try {
      const { p, a } = await previewThenApply("OWNER", "add email send sequence tool and use sonnet");
      expect(p.droppedTools).toEqual(["email_send_sequence"]);
      expect(a.err).toBeUndefined();
      const row = await agentRow();
      expect(row.model).toBe("claude-sonnet-5-5");
      expect(row.tools).toEqual(BASE_TOOLS);
    } finally {
      await db.tenant.update({ where: { id: seed.tenantId }, data: { plan: "INDIVIDUAL" } });
    }
  });

  it("a paid tool (image generation) is dropped for every role in the preview (plan), the rest is applied", async () => {
    const { p, a } = await previewThenApply("OWNER", "add image generation tool and use sonnet");
    expect(p.droppedTools).toEqual(["generate_image"]);
    expect(a.err).toBeUndefined();
    const row = await agentRow();
    expect(row.model).toBe("claude-sonnet-5-5");
    expect(row.tools).toEqual(BASE_TOOLS);
  });

  it("APPLY STAYS GUARDED: a client that sends an unregistered name itself still gets 400 and NOTHING is written", async () => {
    await reset();
    const before = await agentRow();
    const a = await call(apply, "OWNER", { confirmed: true, updatedConfig: { name: "Writer", role: "writer", systemPrompt: "changed", model: "claude-sonnet-5-5", temperature: 0.7, maxTokens: 1024, tools: ["web_search", "send_email"] } });
    expect(a.err?.status ?? a.err?.statusCode).toBe(400);
    const after = await agentRow();
    expect(after.systemPrompt).toBe(before.systemPrompt);
    expect(after.tools).toEqual(BASE_TOOLS);
  });

  it("legacy: an agent that ALREADY carries a v0.2.8 invented name keeps it through an unrelated edit, and the user can still remove it by name", async () => {
    await db.agent.update({ where: { id: agentId, company: { tenantId: seed.tenantId } }, data: { tools: ["web_search", "post_to_linkedin"] } });
    const p = await call(preview, "OWNER", { instruction: "use sonnet" });
    const a = await call(apply, "OWNER", { confirmed: true, updatedConfig: p.res.body.preview.updatedConfig });
    expect(a.err).toBeUndefined();
    expect((await agentRow()).tools).toEqual(["web_search", "post_to_linkedin"]);

    const p2 = await call(preview, "OWNER", { instruction: "remove linkedin tool" });
    const a2 = await call(apply, "OWNER", { confirmed: true, updatedConfig: p2.res.body.preview.updatedConfig });
    expect(a2.err).toBeUndefined();
    expect((await agentRow()).tools).toEqual(["web_search"]);
  });
});
