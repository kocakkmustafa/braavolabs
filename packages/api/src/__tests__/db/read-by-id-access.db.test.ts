/**
 * Who may read a run and an agent by id, what a run says about its approvals, and what an agent may do to a draft: real
 * routers over HTTP on a real Postgres (owner, and the restricted aicos_app role when TEST_RUNTIME_DATABASE_URL is set).
 * Only the sign-in is replaced: it takes the person from two headers and binds the tenant, as the real one does.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import express, { type Router } from "express";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../middleware/auth", async (orig) => {
  const { runWithTenant } = await import("../../lib/tenant-context");
  return {
    ...(await orig<object>()),
    authMiddleware: (req: any, _res: unknown, next: () => void) => {
      req.auth = { tenantId: req.headers["x-tenant"], userId: req.headers["x-user"], role: "ADMIN" };
      runWithTenant(req.auth.tenantId, async () => next());
    },
  };
});

const d = hasTestDb ? describe : describe.skip;
type Person = { tenantId: string; userId: string };

d("reading by id and the time of a draft", () => {
  let db: PrismaClient;
  let server: Server;
  let base: string;
  let A: Seed; let B: Seed;
  let member: Person; let colleague: Person; let stranger: Person;
  let runId: string; let stepId: string; let agentId: string; let otherCompanyId: string;
  const routes: Record<"runs" | "agents", { method: string; path: string }[]> = { runs: [], agents: [] };

  const person = async (tenantId: string, companyId: string): Promise<Person> => {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "MEMBER" } });
    return { tenantId, userId };
  };
  const ask = async (who: Person, method: string, path: string) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { "x-tenant": who.tenantId, "x-user": who.userId, "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: "{}" }),
    });
    return { status: res.status, body: await res.json() as any };
  };
  const list = (router: Router) => (router as any).stack
    .filter((l: any) => l.route?.path.includes(":"))
    .flatMap((l: any) => Object.keys(l.route.methods).map((m) => ({ method: m.toUpperCase(), path: l.route.path as string })));

  beforeAll(async () => {
    db = makeClient();
    A = await seedTenant(db, "readbyid-a");
    B = await seedTenant(db, "readbyid-b");
    otherCompanyId = (await db.company.create({ data: { tenantId: A.tenantId, name: "Second", slug: `second-${A.tenantId.slice(0, 8)}`, status: "ACTIVE" } })).id;
    member = await person(A.tenantId, A.companyId);
    colleague = await person(A.tenantId, otherCompanyId);
    stranger = await person(B.tenantId, B.companyId);
    agentId = (await db.agent.create({ data: { companyId: A.companyId, name: "Writer", role: "writer", systemPrompt: "Write." } })).id;
    runId = await seedRun(db, A, "WAITING_APPROVAL");
    stepId = (await db.runStep.create({ data: { runId, stepIndex: 0, name: "s1", agentId, reasoning: "" } })).id;

    const { runRouter } = await import("../../modules/run/router");
    const { agentVersionRouter } = await import("../../modules/agent/version-router");
    routes.runs = list(runRouter);
    routes.agents = list(agentVersionRouter);
    const app = express();
    app.use(express.json());
    app.use("/runs", runRouter);
    app.use("/agents", agentVersionRouter);
    app.use((err: any, _req: any, res: any, _next: any) => { res.status(err.statusCode ?? 500).json({ error: err.message }); });
    server = await new Promise<Server>((done) => { const s = app.listen(0, "127.0.0.1", () => done(s)); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);

  afterAll(async () => {
    server?.closeAllConnections();
    await new Promise((done) => (server ? server.close(done) : done(undefined)));
    await dropTenants(db, [A?.tenantId, B?.tenantId].filter(Boolean));
    await db.$disconnect();
  });

  it("every run and step route answers a colleague of another company, and another tenant, as for an unknown id", async () => {
    expect(routes.runs.length).toBeGreaterThan(10);
    // The guard hangs on the name "id": a route that names its first parameter otherwise would pass it by.
    for (const { path } of [...routes.runs, ...routes.agents]) expect(path).toMatch(/^\/(steps\/)?:id(\/|$)/);
    for (const { method, path } of routes.runs) {
      const at = (id: string) => `/runs${path.replace(":id", id).replace(/:\w+/g, "x")}`;
      const unknown = await ask(member, method, at(randomUUID()));
      expect(unknown.status, `${method} ${path}`).toBe(404);
      for (const who of [colleague, stranger]) {
        expect(await ask(who, method, at(path.startsWith("/steps/") ? stepId : runId)), `${method} ${path}`).toEqual(unknown);
      }
    }
    expect((await ask(member, "GET", `/runs/${runId}`)).status).toBe(200);
  }, 60_000);

  it("every agent version route does the same, and a member still reads the versions", async () => {
    expect(routes.agents.length).toBeGreaterThan(3);
    for (const { method, path } of routes.agents) {
      const at = (id: string) => `/agents${path.replace(":id", id).replace(/:\w+/g, "x")}`;
      const unknown = await ask(member, method, at(randomUUID()));
      expect(unknown, `${method} ${path}`).toEqual({ status: 404, body: { error: "Agent not found" } });
      for (const who of [colleague, stranger]) expect(await ask(who, method, at(agentId)), `${method} ${path}`).toEqual(unknown);
    }
    expect((await ask(member, "GET", `/agents/${agentId}/versions`)).status).toBe(200);
  }, 60_000);

  it("the run shows its approvals in the form of the approval list, with the question and the expiry", async () => {
    const inner = { nonce: randomUUID(), actionHash: randomUUID() };
    await db.approval.create({ data: { runId, tenantId: A.tenantId, type: "EXTERNAL_CONTROL", description: "Send", metadata: { toolName: "send_email", toolInput: { to: "a@example.invalid" }, note: inner.nonce }, ...inner } });
    await db.approval.create({ data: { runId, tenantId: A.tenantId, type: "INPUT", description: "Which one?", status: "REJECTED", metadata: { question: "Which one of the two?", closedBy: "system:expiry", other: inner.nonce } } });
    const { body } = await ask(member, "GET", `/runs/${runId}`);
    expect(body.approvals).toHaveLength(2);
    const [mail, question] = ["EXTERNAL_CONTROL", "INPUT"].map((type) => body.approvals.find((a: any) => a.type === type));
    expect(mail).toMatchObject({ runId, status: "PENDING", description: "Send", metadata: { toolName: "send_email" } });
    expect(Object.keys(mail.metadata)).toEqual(["toolName"]);
    expect(question.metadata).toEqual({ question: "Which one of the two?", closedBy: "system:expiry" });
    for (const a of body.approvals) for (const key of ["nonce", "actionHash", "tenantId", "consumedAt", "run"]) expect(a).not.toHaveProperty(key);
    expect(JSON.stringify(body.approvals)).not.toContain(inner.nonce);
    expect(JSON.stringify(body.approvals)).not.toContain(inner.actionHash);
  });

  it("an agent sets the wished time of a waiting draft of its company, and nothing else on any draft", async () => {
    const { getTool } = await import("../../modules/agent/registry");
    const { withActingScope } = await import("../../modules/agent/tool-executor");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const publishAt = "2027-01-05T09:00:00Z";
    const draft = (companyId: string, status = "PENDING") => db.draft.create({ data: { companyId, type: "SOCIAL_POST", title: "Post", content: {}, status } as never });
    const wish = (draftId: string, over: Record<string, unknown> = {}, who = { t: A.tenantId, c: A.companyId as string | null }) => runWithTenant(who.t, async () =>
      getTool("schedule_content")!.handler(withActingScope("schedule_content", { draftId, publishAt, ...over }, who.t, who.c)) as Promise<any>);
    const now = (id: string) => db.draft.findUniqueOrThrow({ where: { id } });

    const waiting = await draft(A.companyId);
    expect(await wish(waiting.id)).toMatchObject({ draftId: waiting.id, status: "PENDING" });
    expect(await now(waiting.id)).toMatchObject({ status: "PENDING", scheduledAt: new Date(publishAt) });

    for (const status of ["APPROVED", "PUBLISHED", "REJECTED", "ARCHIVED"]) {
      const decided = await draft(A.companyId, status);
      expect(await wish(decided.id)).toMatchObject({ status: "FAILED", error: expect.stringContaining(status) });
      expect(await now(decided.id)).toEqual(decided);
    }
    const foreign = [await draft(otherCompanyId), await draft(B.companyId)];
    for (const f of foreign) {
      // The company and tenant that the model names itself change nothing.
      expect(await wish(f.id, { companyId: f.companyId, tenantId: B.tenantId })).toEqual({ status: "FAILED", error: `Draft not found: ${f.id}` });
      expect(await now(f.id)).toEqual(f);
    }
    expect(await wish(waiting.id, { publishAt: "2028-01-01" }, { t: A.tenantId, c: null })).toMatchObject({ status: "FAILED" });
    for (const bad of ["tomorrow", "", "2027-13-45T09:00:00Z", null, 5]) {
      expect(await wish(waiting.id, { publishAt: bad })).toMatchObject({ status: "FAILED", error: expect.stringContaining("ISO 8601") });
    }
    expect((await now(waiting.id)).scheduledAt).toEqual(new Date(publishAt));
  });
});
