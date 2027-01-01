// MAL-11 w: POST /runs/steps/:id/rerun never leaves the old step row RUNNING. Real HTTP, router, executor, agent loop,
// provider client, team model policy and PostgreSQL (schema owner, and the restricted aicos_app role in CI). Stood in:
// only the socket (safeExternalFetch), the queue and push. No request leaves the process, no real key.
import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();

const wire = vi.hoisted(() => ({ efforts: [] as unknown[], status: 200, during: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("../../lib/ssrf", async original => ({
  ...await original<typeof import("../../lib/ssrf")>(),
  safeExternalFetch: async (_url: string, init?: { body?: unknown }) => {
    const body = JSON.parse(String(init?.body));
    wire.efforts.push(body.reasoning_effort);
    await wire.during?.();
    if (wire.status !== 200) return new Response("bad request", { status: wire.status });
    return new Response(JSON.stringify({ model: body.model, choices: [{ message: { content: "done again" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 30, completion_tokens: 10 } }), { status: 200, headers: { "content-type": "application/json" } });
  },
}));
/** Runs once between a request's first reads and its take of the row. */
const stall = vi.hoisted(() => ({ once: undefined as undefined | (() => Promise<unknown>) }));
vi.mock("../../modules/governance/engine", async original => {
  const real = await original<typeof import("../../modules/governance/engine")>();
  return { ...real, scopeStopRefusal: async (...args: Parameters<typeof real.scopeStopRefusal>) => {
    const hook = stall.once;
    stall.once = undefined;
    await hook?.();
    return real.scopeStopRefusal(...args);
  } };
});
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));

const OLD = { startedAt: new Date("2026-11-30T10:00:00.000Z"), completedAt: new Date("2026-11-30T10:01:00.000Z"),
  createdAt: new Date("2026-11-30T09:59:00.000Z"), error: "old error", costUsd: 0.5 };

describe.skipIf(!hasTestDb)("MAL-11 w: the old row of a step rerun", () => {
  let db: ReturnType<typeof makeClient>;
  let server: Server;
  let base: string;
  let encrypt: typeof import("../../lib/encryption").encryptForTenant;
  const tenants: string[] = [];

  beforeAll(async () => {
    db = makeClient();
    ({ encryptForTenant: encrypt } = await import("../../lib/encryption"));
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/runs", runRouter);
    app.use(errorHandler);
    await new Promise<void>(done => { server = app.listen(0, "127.0.0.1", done); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/runs/steps`;
  });
  beforeEach(() => { wire.efforts = []; wire.status = 200; wire.during = undefined; stall.once = undefined; });
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await new Promise<void>(done => server.close(() => done()));
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function setup(status: "FAILED" | "ROLLED_BACK" = "FAILED", agentRole = "operator") {
    const seed = await seedTenant(db, "mal11wr");
    const { tenantId, companyId } = seed;
    tenants.push(tenantId);
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "s", agentRole, order: 0 }] as never } });
    const agent = await db.agent.create({ data: { companyId, name: "operator", role: "operator", systemPrompt: "" } });
    await db.userAIConfig.create({ data: { tenantId, provider: "CEREBRAS", model: "gpt-oss-120b", isDefault: true, encryptedApiKey: encrypt("synthetic-not-a-key", tenantId) } });
    const user = async () => {
      const id = randomUUID();
      await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role: "ADMIN" } });
      await db.companyMember.create({ data: { tenantId, userId: id, companyId } });
      return id;
    };
    const owner = await user();
    const runId = await seedRun(db, seed, "FAILED", "FAILED");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: owner } });
    const old = await db.runStep.create({ data: { ...OLD, runId, agentId: agent.id, stepIndex: 0, name: "s", status, reasoning: "seed" } });
    const post = async (action: string, id = old.id, as = owner) => {
      const res = await fetch(`${base}/${id}/${action}`, { method: "POST", headers: { "content-type": "application/json",
        authorization: `Bearer ${jwt.sign({ userId: as, tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` }, body: "{}" });
      return { status: res.status, body: await res.json() as Record<string, any> };
    };
    const rows = () => db.runStep.findMany({ where: { runId }, orderBy: { createdAt: "asc" } });
    /** The old row is exactly what it was; the attempts of the reruns stand on their own rows. */
    const expectRows = async (...attempts: string[]) => {
      const [first, ...rest] = await rows();
      expect(first).toEqual(old);
      expect(rest.map(r => r.status)).toEqual(attempts);
      for (const r of rest) expect(r.completedAt).not.toBeNull();
    };
    return { ...seed, runId, old, owner, user, post, rows, expectRows };
  }

  it.each(["FAILED", "ROLLED_BACK"] as const)("a %s row: the rerun completes on its own row, and a second click runs nothing again", async (status) => {
    const s = await setup(status);
    wire.during = async () => {
      // while the rerun works the old row keeps others out
      expect((await s.rows()).map(r => r.status)).toEqual(["RUNNING", "RUNNING"]);
      expect((await s.post("rerun")).status).toBe(400);
    };
    expect(await s.post("rerun")).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
    await s.expectRows("COMPLETED");

    wire.during = undefined;
    const again = await s.post("rerun");
    expect(again.status).toBe(409);
    expect(JSON.stringify(again.body)).toContain("step_attempt_superseded");
    await s.expectRows("COMPLETED");
    expect(wire.efforts).toHaveLength(1);

    // rolling that attempt back opens the rerun again
    const [, attempt] = await s.rows();
    expect((await s.post("rollback", attempt.id)).status).toBe(200);
    expect((await s.post("rerun")).status).toBe(200);
    await s.expectRows("ROLLED_BACK", "COMPLETED");
  }, 30_000);

  it.each(["FAILED", "ROLLED_BACK"] as const)("a %s row of a cancelled run: refused, no model call and no new row", async (status) => {
    const s = await setup(status);
    await db.run.update({ where: { id: s.runId }, data: { status: "CANCELLED" } });
    const res = await s.post("rerun");
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: "step_rerun_run_cancelled" });
    expect(wire.efforts).toHaveLength(0);
    await s.expectRows();
  }, 30_000);

  it("a run cancelled after the request read it: no model call, and no row is left waiting", async () => {
    const s = await setup();
    stall.once = () => db.run.update({ where: { id: s.runId }, data: { status: "CANCELLED" } });
    await s.post("rerun");
    expect(wire.efforts).toHaveLength(0);
    const [first, ...attempts] = await s.rows();
    expect(first).toEqual(s.old);
    expect(attempts.filter(r => r.status === "PENDING" || r.status === "RUNNING")).toEqual([]);
  }, 30_000);

  it("a rerun that fails at the model, twice: both attempts are FAILED, the old row stays rerunnable", async () => {
    const s = await setup();
    wire.status = 400;
    for (let i = 0; i < 2; i++) expect(await s.post("rerun")).toMatchObject({ status: 200, body: { status: "FAILED" } });
    await s.expectRows("FAILED", "FAILED");
  }, 30_000);

  it("a rerun that throws before a row exists", async () => {
    const s = await setup("FAILED", "nobody");
    expect((await s.post("rerun")).status).toBe(400);
    await s.expectRows();
  }, 30_000);

  it("two requests at once start one attempt", async () => {
    const s = await setup();
    wire.during = () => new Promise(done => setTimeout(done, 300));
    const answers = await Promise.all(Array.from({ length: 5 }, () => s.post("rerun")));
    const codes = answers.map(a => a.status).sort();
    expect(codes[0]).toBe(200);
    for (const code of codes.slice(1)) expect([400, 409]).toContain(code);
    expect(wire.efforts).toHaveLength(1);
    await s.expectRows("COMPLETED");
  }, 30_000);

  it("a rollback of the old row while the rerun works is not overwritten", async () => {
    const s = await setup();
    wire.during = () => s.post("rollback");
    expect((await s.post("rerun")).status).toBe(200);
    const [first, attempt] = await s.rows();
    expect(first).toEqual({ ...s.old, status: "ROLLED_BACK" });
    expect(attempt.status).toBe("COMPLETED");
  }, 30_000);

  it.each([[200, "COMPLETED"], [400, "FAILED"]])("a request that stalls while another one reruns the whole step (model answers %s) runs nothing", async (status, attempt) => {
    const s = await setup();
    wire.status = status;
    stall.once = async () => expect((await s.post("rerun")).status).toBe(200);
    const late = await s.post("rerun");
    expect(late.status).toBe(409);
    expect(JSON.stringify(late.body)).toContain("step_rerun_conflict");
    expect(wire.efforts).toHaveLength(1);
    await s.expectRows(attempt);
  }, 30_000);

  it("a request that reads while another rerun is working, and stalls until that one failed, runs nothing", async () => {
    const s = await setup();
    // the state such a request reads: the row as it was, and the other rerun's attempt still working
    const { id } = await db.runStep.create({ data: { runId: s.runId, agentId: s.old.agentId, stepIndex: 0, name: "s", status: "RUNNING", reasoning: "seed" } });
    stall.once = () => db.runStep.update({ where: { id }, data: { status: "FAILED", completedAt: new Date() } });
    const late = await s.post("rerun");
    expect(late.status).toBe(409);
    expect(JSON.stringify(late.body)).toContain("step_rerun_conflict");
    expect(wire.efforts).toEqual([]);
    await s.expectRows("FAILED");
    // read again, the step can be rerun
    expect((await s.post("rerun")).status).toBe(200);
    await s.expectRows("FAILED", "COMPLETED");
  }, 30_000);

  it.each(["false", "true"])("a queued run in a worker (no request tenant, metered sends %s): unchanged under another tenant's rule, capped under its own", async (metered) => {
    vi.stubEnv("PROVIDER_SPEND_CAP", metered);
    const s = await setup();
    await db.run.update({ where: { id: s.runId }, data: { status: "RUNNING", state: null } });
    const { executeStep } = await import("../../modules/pipeline/executor");
    const { withRunOwnerActor } = await import("../../services/team-model-policy");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const work = () => runWithoutTenant("worker:pipeline-runs", () => withRunOwnerActor(s.runId, s.tenantId, () =>
      executeStep(s.runId, { name: "s", agentRole: "operator", order: 0 }, 0, {}, undefined)));
    for (const tenantId of [randomUUID(), s.tenantId]) {
      vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId, companyId: s.companyId,
        allowed: [{ provider: "CEREBRAS", model: "gpt-oss-120b" }], maxEffort: "medium" }]));
      expect(await work()).toMatchObject({ status: "COMPLETED" });
    }
    expect(wire.efforts).toEqual([undefined, "medium"]);
  }, 30_000);

  it("with exact action approval on the rerun does not wait for its own row", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    const s = await setup();
    const { PARK_WAIT } = await import("../../modules/pipeline/approval-resume");
    const before = Date.now();
    expect(await s.post("rerun")).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
    expect(Date.now() - before).toBeLessThan(PARK_WAIT.maxMs / 2);
    await s.expectRows("COMPLETED");
  }, 60_000);

  it("under a team model policy: the owner's rerun runs capped, another admin's is refused, and both give the row back", async () => {
    const s = await setup();
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: s.tenantId, companyId: s.companyId,
      allowed: [{ provider: "CEREBRAS", model: "gpt-oss-120b" }], maxEffort: "medium" }]));
    expect(await s.post("rerun", s.old.id, await s.user())).toMatchObject({ status: 200, body: { status: "FAILED" } });
    expect(wire.efforts).toEqual([]);
    await s.expectRows("FAILED");
    expect(await s.post("rerun")).toMatchObject({ status: 200, body: { status: "COMPLETED" } });
    expect(wire.efforts).toEqual(["medium"]);
    await s.expectRows("FAILED", "COMPLETED");
  }, 30_000);
});
