import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";

vi.mock("../../pipeline/runner", () => ({ enqueueRun: vi.fn(async () => "synthetic") }));
vi.mock("../../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("binds explicit manual starts only, fences closure and tracks incomplete receipts", async () => {
  const key = randomUUID();
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("WORK_SESSIONS", "false");
  const http = globalThis.fetch;
  vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
  const { pipelineRouter } = await import("../../pipeline/router");
  const { jobsRouter } = await import("../router");
  const { errorHandler } = await import("../../../middleware/error");
  const { redis } = await import("../../../lib/redis");
  const { tenantTx } = await import("../../../lib/db");
  const { readWorkSession } = await import("../../../lib/work-session");
  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/jobs", jobsRouter);
  app.use("/pipelines", pipelineRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "sessions");
    tenants.push(tenantId);
    const peer = await seedTenant(db, "foreign");
    tenants.push(peer.tenantId);
    const userId = randomUUID(), other = randomUUID();
    for (const id of [userId, other]) {
      await db.user.create({ data: { id, tenantId, email: id + "@example.invalid" } });
      await db.companyMember.create({ data: { userId: id, tenantId, companyId } });
    }
    const agent = await db.agent.create({ data: { companyId, name: "test", role: "test", systemPrompt: "" } });
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps: [{ name: "test" }] } });
    const post = (path: string, body: unknown, actor: string = userId) => http(url + path, {
      method: "POST", body: JSON.stringify(body), headers: {
        "Content-Type": "application/json", Authorization: "Bearer " + jwt.sign({ userId: actor, tenantId, role: "OWNER" }, key),
      },
    });
    const open = "/jobs/work-sessions";
    const trigger = "/pipelines/" + pipelineId + "/run";
    expect((await post(open, { companyId })).status).toBe(404);
    expect((await post(trigger, { workSessionId: randomUUID() })).status).toBe(404);
    vi.stubEnv("WORK_SESSIONS", "true");
    expect((await post(open, { companyId: peer.companyId })).status).toBe(404);
    const created = await post(open, { companyId });
    expect(created.status).toBe(201);
    const { sessionId } = await created.json() as { sessionId: string };
    const close = open + "/" + sessionId + "/close";
    const join = { workSessionId: sessionId };
    const second = await db.company.create({ data: { tenantId, name: "second", slug: randomUUID(), status: "ACTIVE" } });
    await db.companyMember.create({ data: { tenantId, userId, companyId: second.id } });
    const separate = await post(open, { companyId: second.id });
    const foreign = await separate.json() as { sessionId: string };
    expect((await post(trigger, { workSessionId: foreign.sessionId })).status).toBe(404);
    expect((await post(trigger, join, other)).status).toBe(404);
    expect((await post(close, { companyId }, other)).status).toBe(404);
    expect((await post(trigger, { input: join })).status).toBe(201);
    expect(await db.workSessionRun.count({ where: { sessionId } })).toBe(0);
    const started = await post(trigger, join);
    expect(started.status).toBe(201);
    const { id: runId } = await started.json() as { id: string };
    const read = (actor = userId) => runWithTenant(tenantId, () => tenantTx(tx =>
      readWorkSession(tx, { tenantId, userId: actor }, runId), { isolationLevel: "RepeatableRead" }));
    expect(await read()).toMatchObject({ runIds: [runId], revision: 2, complete: false });
    expect(await read(other)).toBeNull();
    expect(await runWithTenant(peer.tenantId, () => tenantTx(tx =>
      readWorkSession(tx, { tenantId: peer.tenantId, userId }, runId)))).toBeNull();
    const plan = { message: "Müşteri raporunu hazırla", workspaceId: companyId };
    const { planHash } = await (await post("/jobs/plan", plan)).json() as { planHash: string };
    const start = { ...plan, ...join, planHash, idempotencyKey: randomUUID() };
    expect((await post("/jobs/start", start)).status).toBe(201);
    expect((await post("/jobs/start", start)).status).toBe(200);
    expect((await post("/jobs/start", { ...start, workSessionId: randomUUID() })).status).toBe(409);
    expect((await read())?.runIds).toHaveLength(2);
    await expect(db.workSessionRun.delete({ where: { runId } })).rejects.toThrow(/Immutable/);
    await expect(db.workSessionRun.update({ where: { runId }, data: { sessionId } })).rejects.toThrow(/Immutable/);
    vi.stubEnv("WORK_SESSIONS", "false");
    expect((await post("/jobs/start", { ...start, workSessionId: undefined }, other)).status).toBe(409);
    vi.stubEnv("WORK_SESSIONS", "true");
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const claimAt = new Date();
    const step = await db.runStep.create({ data: {
      runId, agentId: agent.id, name: "test", stepIndex: 0, reasoning: "", status: "RUNNING", startedAt: claimAt,
    } });
    const hold = await db.spendHold.create({ data: {
      tenantId, callId: randomUUID(), binding: randomUUID(), companyId, projectId: pipelineId, runId,
      stepId: step.id, agentId: agent.id, model: "synthetic", claimAt, maximum: 100n,
      payer: "tenant", keySource: "tenant", state: "open",
    } });
    expect(await read()).toMatchObject({ revision: 6, complete: false });
    const [raced, stop] = await Promise.all([post(trigger, join), post(close, { companyId })]);
    expect([201, 409]).toContain(raced.status);
    expect(stop.status).toBe(200);
    const n = raced.status === 201 ? 3 : 2;
    expect((await post(trigger, join)).status).toBe(409);
    expect((await post(close, { companyId })).status).toBe(200);
    expect((await read())?.runIds).toHaveLength(n);
    expect(await read()).toMatchObject({ revision: n + 5, closed: true });
    await db.run.update({ where: { id: runId }, data: { status: "CANCELLED" } });
    await db.spendHold.updateMany({ where: { tenantId, callId: hold.callId },
      data: { state: "settled", actual: 1n, closedAt: new Date() } });
    expect(await read()).toMatchObject({ revision: n + 7, complete: false });
    expect(await db.activityLog.count({ where: { resourceId: sessionId, action: "work_session.close" } })).toBe(1);
    await db.run.update({ where: { id: runId }, data: { ownerUserId: other } });
    expect(await read()).toBeNull();
    expect((await post("/jobs/start", start)).status).toBe(404);
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId } });
    await db.companyMember.deleteMany({ where: { companyId, userId } });
    expect(await read()).toBeNull();
    expect((await post(close, { companyId })).status).toBe(404);
    expect((await post("/jobs/start", start)).status).toBe(404);
    await db.user.delete({ where: { id: userId } });
    expect(await db.workSession.findUnique({ where: { id: sessionId } })).toMatchObject({ ownerId: null, closed: true });
    expect((await post("/jobs/start", { ...start, workSessionId: undefined }, other)).status).toBe(409);
  } finally {
    server.close();
    redis.disconnect();
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}, 30000);
