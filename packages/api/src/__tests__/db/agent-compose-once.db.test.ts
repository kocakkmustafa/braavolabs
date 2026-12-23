/**
 * One press saves one agent, on a real Postgres with the real confirm handler: a browser may send the confirm request
 * again by itself after a lost connection (measured: 2 to 4 arrivals, 0.05 to 0.8 s apart). The key is taken in the
 * database in one step, so arrivals at the same moment save one agent and one activity entry.
 * Runs as the owner and, with TEST_RUNTIME_DATABASE_URL, as the restricted role `aicos_app`.
 * Skips unless TEST_DATABASE_URL is set.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
const DRAFT = { name: "Mail digest", role: "mail_digest", systemPrompt: "Summarise the unread mail of the day.", tools: [] as string[] };

d("compose/confirm with a one-time key", () => {
  let db: PrismaClient;
  let a: Seed;
  let b: Seed;
  let confirm: Handler;
  let env: { AGENT_QUOTA_ENABLED: boolean };
  let quota: Partial<Record<string, number>>;

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    a = await seedTenant(db, "once-a");
    b = await seedTenant(db, "once-b");
    const { companyRouter } = await import("../../modules/company/router");
    env = (await import("../../config/env")).env as unknown as typeof env;
    quota = (await import("../../modules/company/agent-capacity")).AGENT_QUOTA_BY_PLAN;
    const layer = (companyRouter as Router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
      .stack.find((l) => l.route?.path === "/:id/agents/compose/confirm" && l.route.methods.post);
    confirm = layer!.route!.stack.at(-1)!.handle;
  });
  afterAll(async () => {
    await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
  });
  beforeEach(async () => {
    for (const s of [a, b]) {
      await db.agent.deleteMany({ where: { company: { tenantId: s.tenantId } } });
      await db.activityLog.deleteMany({ where: { tenantId: s.tenantId } });
    }
  });

  async function send(body: Record<string, unknown>, who: { seed?: Seed; userId?: string; companyId?: string } = {}) {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const seed = who.seed ?? a;
    const out: { status: number; body?: any; err?: any } = { status: 200 };
    const res = { status(c: number) { out.status = c; return this; }, json(v: unknown) { out.body = v; return this; } };
    await runWithTenant(seed.tenantId, async () => {
      await confirm({ params: { id: who.companyId ?? seed.companyId }, query: {}, auth: { tenantId: seed.tenantId, userId: who.userId ?? "person-1", role: "OWNER" },
        body: { confirmed: true, draft: DRAFT, ...body } }, res, (e?: unknown) => { out.err = e; });
    });
    return out;
  }
  const agents = (s = a) => db.agent.count({ where: { company: { tenantId: s.tenantId } } });
  const entries = (s = a) => db.activityLog.count({ where: { tenantId: s.tenantId, action: "agent.compose" } });

  it("the same key one after the other: the first agent comes back, one agent and one activity entry", async () => {
    const idempotencyKey = randomUUID();
    const draft = { ...DRAFT, tools: ["invented_tool"] };
    const first = await send({ idempotencyKey, draft });
    const second = await send({ idempotencyKey, draft });
    expect(first).toMatchObject({ status: 201, body: { agent: { ...DRAFT, companyId: a.companyId }, droppedTools: ["invented_tool"] } });
    expect(second.err).toBeUndefined();
    expect(second.status).toBe(200);
    expect(second.body.agent.id).toBe(first.body.agent.id);
    expect(second.body.droppedTools).toEqual(["invented_tool"]);
    expect([await agents(), await entries()]).toEqual([1, 1]);
    const entry = await db.activityLog.findFirstOrThrow({ where: { tenantId: a.tenantId, action: "agent.compose" } });
    expect(entry).toMatchObject({ actor: "person-1", resource: "agent", resourceId: first.body.agent.id, details: { companyId: a.companyId, source: "draft" } });
  });

  it("several confirms at the same moment save one agent; every arrival gets it", async () => {
    for (let round = 0; round < 5; round++) {
      const idempotencyKey = randomUUID();
      const all = await Promise.all(Array.from({ length: 6 }, () => send({ idempotencyKey })));
      expect(all.map((r) => r.err)).toEqual(Array(6).fill(undefined));
      expect(new Set(all.map((r) => r.body.agent.id)).size).toBe(1);
      expect(all.filter((r) => r.status === 201)).toHaveLength(1);
      expect([await agents(), await entries()]).toEqual([round + 1, round + 1]);
    }
  });

  it("the same key with another draft is refused and saves nothing", async () => {
    const idempotencyKey = randomUUID();
    await send({ idempotencyKey });
    for (const change of [{ name: "Other" }, { role: "other_role" }, { systemPrompt: "Delete the unread mail of the day." }, { tools: ["web_search"] }]) {
      expect((await send({ idempotencyKey, draft: { ...DRAFT, ...change } })).err).toMatchObject({ statusCode: 409, code: "IDEMPOTENCY_KEY_REUSED" });
    }
    expect([await agents(), await entries()]).toEqual([1, 1]);
  });

  it("the key counts only for its tenant, person and company", async () => {
    const idempotencyKey = randomUUID();
    const second = await db.company.create({ data: { id: randomUUID(), tenantId: a.tenantId, name: "Second", slug: `second-${randomUUID().slice(0, 8)}`, status: "ACTIVE" } });
    const mine = await send({ idempotencyKey });
    const others = [await send({ idempotencyKey }, { seed: b }), await send({ idempotencyKey }, { userId: "person-2" }), await send({ idempotencyKey }, { companyId: second.id })];
    expect(others.map((r) => r.status)).toEqual([201, 201, 201]);
    expect(new Set([mine, ...others].map((r) => r.body.agent.id)).size).toBe(4);
    expect([await agents(a), await agents(b)]).toEqual([3, 1]);
    // A company of another tenant is not reachable, whatever the key says.
    expect((await send({ idempotencyKey }, { seed: b, companyId: a.companyId })).err).toMatchObject({ statusCode: 404 });
  });

  it("a client without a key is served as before: every request saves", async () => {
    const both = [await send({}), await send({})];
    expect(both.map((r) => r.status)).toEqual([201, 201]);
    expect([await agents(), await entries()]).toEqual([2, 2]);
    for (const idempotencyKey of ["short", "x".repeat(129), 12345678, null]) {
      expect((await send({ idempotencyKey })).err?.name).toBe("ZodError");
    }
    expect(await agents()).toBe(2);
  });

  it("a late repeat after an edit gets the edited agent, after a delete it makes no new one", async () => {
    const idempotencyKey = randomUUID();
    const { body } = await send({ idempotencyKey });
    await db.agent.update({ where: { id: body.agent.id, company: { tenantId: a.tenantId } }, data: { name: "Renamed" } });
    expect((await send({ idempotencyKey })).body.agent).toMatchObject({ id: body.agent.id, name: "Renamed" });
    await db.agent.delete({ where: { id: body.agent.id, company: { tenantId: a.tenantId } } });
    expect((await send({ idempotencyKey })).err).toMatchObject({ statusCode: 409, code: "COMPOSED_AGENT_GONE" });
    expect(await agents()).toBe(0);
  });

  it("a failed save gives the key back: the next try saves", async () => {
    const idempotencyKey = randomUUID();
    const gone = await db.company.create({ data: { id: randomUUID(), tenantId: a.tenantId, name: "Gone", slug: `gone-${randomUUID().slice(0, 8)}`, status: "ACTIVE" } });
    const { createComposedAgentOnce } = await import("../../modules/company/agent-compose-once");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const save = () => runWithTenant(a.tenantId, () => createComposedAgentOnce({ tenantId: a.tenantId, userId: "person-1", role: "OWNER", companyId: gone.id, key: idempotencyKey, approved: DRAFT, agent: DRAFT, details: {} }));
    await db.company.delete({ where: { id: gone.id, tenantId: a.tenantId } });
    await expect(save()).rejects.toThrow();
    expect(await entries()).toBe(0); // the claim rolled back with the agent
    await db.company.create({ data: { id: gone.id, tenantId: a.tenantId, name: "Back", slug: `back-${randomUUID().slice(0, 8)}`, status: "ACTIVE" } });
    expect(await save()).toMatchObject({ replayed: false });
  });

  it("filters the tools by the person's role itself, stores only the accepted ones and records the rest", async () => {
    const { createComposedAgentOnce } = await import("../../modules/company/agent-compose-once");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const tools = ["generate_report", "email_send_sequence", "never_registered"];
    const save = (role: string, key: string) => runWithTenant(a.tenantId, () => createComposedAgentOnce({ tenantId: a.tenantId, userId: "person-1", role, companyId: a.companyId, key, approved: { ...DRAFT, tools }, agent: { ...DRAFT, tools }, details: { source: "draft" } }));
    const key = randomUUID();
    const member = await save("MEMBER", key);
    expect(member.agent.tools).toEqual(["generate_report"]);
    expect(member.details.policyDroppedTools).toEqual(["email_send_sequence", "never_registered"]);
    expect((await db.agent.findFirstOrThrow({ where: { id: member.agent.id, company: { tenantId: a.tenantId } } })).tools).toEqual(["generate_report"]);
    // A repeat after the role changed gets what the first arrival saved.
    expect(await save("ADMIN", key)).toMatchObject({ replayed: true, agent: { id: member.agent.id, tools: ["generate_report"] }, details: { policyDroppedTools: ["email_send_sequence", "never_registered"] } });
    expect((await save("ADMIN", randomUUID())).agent.tools).toEqual(["generate_report", "email_send_sequence"]);
  });

  it("with the agent quota on, a repeat for the last free place gets the agent, a new key is refused, nothing deadlocks", async () => {
    const before = env.AGENT_QUOTA_ENABLED;
    env.AGENT_QUOTA_ENABLED = true;
    quota.INDIVIDUAL = 1;
    try {
      const idempotencyKey = randomUUID();
      const all = await Promise.all([...Array.from({ length: 4 }, () => send({ idempotencyKey })), ...Array.from({ length: 3 }, () => send({ idempotencyKey: randomUUID() }))]);
      expect(await agents()).toBe(1);
      expect(await entries()).toBe(1);
      const saved = all.filter((r) => !r.err);
      expect(new Set(saved.map((r) => r.body.agent.id)).size).toBe(1);
      expect([1, 4]).toContain(saved.length); // one of the other keys was first, or all four arrivals of this key got the agent
      for (const r of all.filter((x) => x.err)) expect(r.err).toMatchObject({ statusCode: 402, code: "AGENT_LIMIT_REACHED" });
    } finally {
      env.AGENT_QUOTA_ENABLED = before;
      delete quota.INDIVIDUAL;
    }
  });
});
