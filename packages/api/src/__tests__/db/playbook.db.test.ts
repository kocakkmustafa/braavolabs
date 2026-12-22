/**
 * EK1-08 (BRA-445) — playbook capture and replay limit on real PostgreSQL, through the real routers.
 * Synthetic data only; the run queue is stubbed, no provider or outbound call.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

vi.mock("../../modules/pipeline/runner", () => ({
  enqueueRun: vi.fn(async () => "synthetic"), registerSchedule: vi.fn(), removeSchedule: vi.fn(),
}));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next() }));
bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("captures a playbook only from a successful authorized run and holds every replay to its cap", async () => {
  const key = randomUUID();
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("PLAYBOOK_CAPTURE", "false");
  const http = globalThis.fetch;
  vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
  const { pipelineRouter } = await import("../../modules/pipeline/router");
  const { templatesRouter } = await import("../../modules/templates/templates.router");
  const { errorHandler } = await import("../../middleware/error");
  const { redis } = await import("../../lib/redis");
  const db = makeClient();
  const app = express();
  app.use(express.json());
  app.use("/pipelines", pipelineRouter);
  app.use("/templates", templatesRouter);
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const seed = await seedTenant(db, "playbook");
    const peer = await seedTenant(db, "playbook-peer");
    tenants.push(seed.tenantId, peer.tenantId);
    const { tenantId, companyId, pipelineId } = seed;
    const owner = randomUUID(), member = randomUUID(), admin = randomUUID(), stranger = randomUUID();
    for (const [id, t, c] of [[owner, tenantId, companyId], [member, tenantId, companyId], [admin, tenantId, companyId], [stranger, peer.tenantId, peer.companyId]]) {
      await db.user.create({ data: { id, tenantId: t, email: id + "@example.invalid", role: id === admin || id === stranger ? "ADMIN" : "MEMBER" } });
      await db.companyMember.create({ data: { userId: id, tenantId: t, companyId: c } });
    }
    const roles: Record<string, [string, string]> = {
      [owner]: [tenantId, "MEMBER"], [member]: [tenantId, "MEMBER"], [admin]: [tenantId, "ADMIN"], [stranger]: [peer.tenantId, "ADMIN"],
    };
    const call = (method: string, path: string, body: unknown, actor = owner) => http(url + path, {
      method, body: JSON.stringify(body), headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer " + jwt.sign({ userId: actor, tenantId: roles[actor][0], role: roles[actor][1] }, key),
      },
    });
    const post = (path: string, body: unknown, actor = owner) => call("POST", path, body, actor);
    // Other test files write to the same database, so the save can lose a serializable race; the answer says to try again.
    const capture = async (runId: string, actor = owner) => {
      for (let left = 10; ; left--) {
        const r = await post("/templates/playbooks/from-run", { runId }, actor);
        if (!left || (await r.clone().json() as { error?: string }).error !== "The run changed while saving. Try again.") return r;
      }
    };

    const agent = await db.agent.create({ data: { companyId, name: "Writer", role: "writer", systemPrompt: "synthetic", tools: ["read_file"] } });
    const steps = [{ name: "Draft", order: 0, agentRole: "writer" }, { name: "Check", order: 1, agentRole: "writer" }];
    await db.pipeline.update({ where: { id: pipelineId }, data: { steps } });
    await new Promise((r) => setTimeout(r, 5));

    type RunOpts = { status?: "COMPLETED" | "FAILED"; stepStatus?: "COMPLETED" | "FAILED"; approval?: "APPROVED" | "REJECTED" | "PENDING";
      delivered?: boolean; ownerUserId?: string | null; costUsd?: number; jobBudget?: object | null };
    const makeRun = async (o: RunOpts = {}) => {
      const run = await db.run.create({ data: {
        pipelineId, tenantId, workspaceId: companyId, status: o.status ?? "COMPLETED", trigger: "manual",
        ownerUserId: o.ownerUserId === undefined ? owner : o.ownerUserId,
        costUsd: o.costUsd ?? 0.5,
        ...(o.jobBudget === null ? {} : { jobBudget: o.jobBudget ?? { maxUsd: 1, maxSteps: 5, warnRatio: 0.8 } }),
        ...(o.delivered === false ? {} : { deliveryApprovedAt: new Date(), deliveryApprovedById: owner }),
      } });
      for (const [i, s] of steps.entries()) {
        await db.runStep.create({ data: { runId: run.id, agentId: agent.id, stepIndex: i, name: s.name, reasoning: "synthetic",
          status: i === 1 ? (o.stepStatus ?? "COMPLETED") : "COMPLETED", promptTokens: 10, completionTokens: 5 } });
      }
      await db.approval.create({ data: { runId: run.id, description: "synthetic", status: o.approval ?? "APPROVED" } });
      return run.id;
    };

    const good = await makeRun();
    // Flag off: the capture route does not exist.
    expect((await capture(good)).status).toBe(404);
    vi.stubEnv("PLAYBOOK_CAPTURE", "true");

    // Not authorized or not successful: refused, nothing created.
    const before = await db.pipeline.count({ where: { companyId } });
    expect((await capture(good, stranger)).status).toBe(404); // other tenant
    expect((await capture(good, member)).status).toBe(403); // member, not owner
    expect((await capture(await makeRun({ status: "FAILED" }))).status).toBe(409);
    expect((await capture(await makeRun({ stepStatus: "FAILED" }))).status).toBe(409);
    expect((await capture(await makeRun({ approval: "REJECTED" }))).status).toBe(409);
    expect((await capture(await makeRun({ approval: "PENDING" }))).status).toBe(409);
    expect((await capture(await makeRun({ delivered: false }))).status).toBe(409);
    expect((await capture(await makeRun({ ownerUserId: null }), admin)).status).toBe(409);
    expect((await capture(await makeRun({ costUsd: 2 }))).status).toBe(409); // over its own maxUsd
    const webhookRun = await makeRun();
    await db.run.update({ where: { id: webhookRun }, data: { trigger: "webhook:orders" } }); // owner assigned later
    const notManual = await capture(webhookRun, admin);
    expect(notManual.status).toBe(409);
    expect((await notManual.json() as { error?: string }).error ?? "").toMatch(/started by a person/);
    expect((await capture(await makeRun({ jobBudget: { maxUsd: "x" } }))).status).toBe(409); // malformed budget
    expect((await post("/templates/playbooks/from-run", { runId: good, extra: 1 })).status).toBe(400);
    expect(await db.pipeline.count({ where: { companyId } })).toBe(before);

    // BRA-474 ONY-06 e: a site permission question of the run is no gate of it, however it ended; a real one beside it is.
    const siteQuestion = (runId: string, status: "REJECTED" | "PENDING") => db.approval.create({ data: { runId, tenantId, type: "INPUT",
      status, description: "Site permission", metadata: { toolName: "browser.read", scopedPermissionQuestion: {} } } });
    for (const status of ["REJECTED", "PENDING"] as const) {
      const blocked = await makeRun({ approval: status });
      await siteQuestion(blocked, "REJECTED");
      expect((await capture(blocked)).status).toBe(409);
      const input = await makeRun();
      await db.approval.create({ data: { runId: input, tenantId, type: "INPUT", status, description: "synthetic", metadata: { toolName: "ask_user" } } });
      expect((await capture(input)).status).toBe(409);
    }
    expect(await db.pipeline.count({ where: { companyId } })).toBe(before);
    const asked = await makeRun();
    await siteQuestion(asked, "REJECTED");
    await siteQuestion(asked, "PENDING");
    expect((await capture(asked)).status).toBe(201);

    // Successful, authorized run: captured by the owner.
    const created = await capture(good);
    expect(created.status).toBe(201);
    const pb = await created.json() as { pipelineId: string; cap: Record<string, number>; capSource: Record<string, string> };
    expect(pb.cap).toEqual({ maxUsd: 1, maxSteps: 5, warnRatio: 0.8 });
    expect(pb.capSource).toEqual({ maxUsd: "inherited", maxSteps: "inherited" });
    const row = await db.pipeline.findUniqueOrThrow({ where: { id: pb.pipelineId } });
    expect(row).toMatchObject({ companyId, trigger: "MANUAL", enabled: false, schedule: null, steps });
    expect(await db.activityLog.count({ where: { tenantId, action: "playbook.capture", resourceId: pb.pipelineId } })).toBe(1);
    expect((await capture(good)).status).toBe(409); // once per run
    expect((await capture(good, admin)).status).toBe(409);

    // An admin may capture another owner's run; a run with no budget inherits the observed step count.
    const noBudget = await capture(await makeRun({ jobBudget: null }), admin);
    expect(noBudget.status).toBe(201);
    expect((await noBudget.json() as { cap: object }).cap).toEqual({ maxSteps: 2, maxUsd: 0.5, warnRatio: 0.8 });

    // Replay limit.
    const replay = "/pipelines/" + pb.pipelineId + "/run";
    const runsOf = () => db.run.count({ where: { pipelineId: pb.pipelineId } });
    const r1 = await post(replay, {});
    expect(r1.status).toBe(201);
    const { id: r1Id } = await r1.json() as { id: string };
    expect((await db.run.findUniqueOrThrow({ where: { id: r1Id } })).jobBudget).toEqual({ maxUsd: 1, maxSteps: 5, warnRatio: 0.8 });
    const r2 = await post(replay, { budget: { maxUsd: 0.25, maxTokens: 100 } }, member);
    expect(r2.status).toBe(201);
    const { id: r2Id } = await r2.json() as { id: string };
    expect((await db.run.findUniqueOrThrow({ where: { id: r2Id } })).jobBudget).toEqual({ maxUsd: 0.25, maxSteps: 5, maxTokens: 100, warnRatio: 0.8 });
    for (const budget of [{ maxUsd: 1.01 }, { maxSteps: 6 }]) {
      const over = await post(replay, { budget });
      expect(over.status).toBe(409);
      expect((await over.json() as { error?: string }).error ?? "").toMatch(/replay limit/);
    }
    expect((await post(replay, {}, stranger)).status).toBe(404);
    expect(await runsOf()).toBe(2);

    // A playbook stays MANUAL and frozen; presentation edits are allowed.
    expect((await call("PATCH", "/pipelines/" + pb.pipelineId, { trigger: "SCHEDULED", schedule: "0 9 * * *" })).status).toBe(409);
    expect((await call("PATCH", "/pipelines/" + pb.pipelineId, { steps: [] })).status).toBe(409);
    expect((await post("/pipelines/" + pb.pipelineId + "/revisions/restore", { index: 0 })).status).toBe(409);
    expect((await call("PATCH", "/pipelines/" + pb.pipelineId, { name: "Renamed playbook" })).status).toBe(200);
    expect((await post(replay, {})).status).toBe(201);

    // Steps changed behind the guard, or permissions widened: the replay refuses.
    await db.pipeline.update({ where: { id: pb.pipelineId }, data: { steps: [{ name: "Other", order: 0, agentRole: "writer" }] } });
    expect((await post(replay, {})).status).toBe(409);
    await db.pipeline.update({ where: { id: pb.pipelineId }, data: { steps } });
    expect((await post(replay, {})).status).toBe(201);
    await db.agent.update({ where: { id: agent.id }, data: { tools: ["read_file", "send_email"] } });
    const widened = await post(replay, {});
    expect(widened.status).toBe(409);
    expect((await widened.json() as { error?: string }).error ?? "").toMatch(/agents or their permissions changed/);
    // And a run made before that agent change can no longer be captured.
    expect((await capture(await makeRun().then(async (id) => {
      await db.agent.update({ where: { id: agent.id }, data: { tools: ["read_file"] } });
      return id;
    }))).status).toBe(409);
    // A damaged marker fails closed.
    await db.pipeline.update({ where: { id: pb.pipelineId }, data: { config: { playbook: "damaged" } } });
    expect((await post(replay, {})).status).toBe(409);
    expect((await call("PATCH", "/pipelines/" + pb.pipelineId, { trigger: "WEBHOOK" })).status).toBe(409);

    // Ordinary pipelines keep the legacy budget path unchanged.
    const legacy = await post("/pipelines/" + pipelineId + "/run", { budget: { maxUsd: 50 } });
    expect(legacy.status).toBe(201);
    const { id: legacyId } = await legacy.json() as { id: string };
    expect((await db.run.findUniqueOrThrow({ where: { id: legacyId } })).jobBudget).toEqual({ maxUsd: 50, warnRatio: 0.8 });
    expect((await post("/pipelines/" + pipelineId + "/run", {})).status).toBe(201);
    // Capturing a playbook replay is refused (save the original job's run).
    await db.run.update({ where: { id: r1Id }, data: { status: "COMPLETED", deliveryApprovedAt: new Date(), deliveryApprovedById: owner } });
    const replayCapture = await capture(r1Id);
    expect(replayCapture.status).toBe(409);
    expect((await replayCapture.json() as { error?: string }).error ?? "").toMatch(/original job's run/);
  } finally {
    server.close();
    await dropTenants(db, tenants);
    await db.$disconnect();
    await redis.quit().catch(() => undefined);
  }
}, 60_000);
