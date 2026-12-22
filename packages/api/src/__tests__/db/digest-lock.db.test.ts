// SOH-09 b on a real PostgreSQL (owner and the restricted aicos_app role):
// parallel digest ticks decided under the lock, the digest ceiling on a run,
// the skip notice's recipients, and the authorized digest setter. No provider,
// push, queue or Redis traffic.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

const add = vi.hoisted(() => vi.fn(async () => ({ id: "job" })));
const workers = vi.hoisted(() => new Map<string, (job: unknown) => Promise<void>>());
vi.mock("../../lib/queue", () => ({
  runQueue: { add }, createWorker: (name: string, fn: (job: unknown) => Promise<void>) => workers.set(name, fn), closeWorkers: vi.fn(),
  scheduleQueue: { getJobSchedulers: vi.fn(), upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));
const keys = vi.hoisted(() => new Set<string>());
vi.mock("../../lib/redis", () => ({ redis: { set: async (key: string) => (keys.has(key) ? null : (keys.add(key), "OK")) } }));
const notifyUser = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../services/push", () => ({ notifyUser, notifyTenantUsers: vi.fn(async () => undefined) }));
vi.mock("../../lib/runEvents", () => ({ publishRunEvent: vi.fn(async () => undefined) }));
const executeStep = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/executor", async original => ({ ...await original<object>(), executeStep }));
bindEnvToTestDb();

describe.skipIf(!hasTestDb)("SOH-09 b digest lock, ceiling and setter on PostgreSQL", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  let slot = 0;
  beforeEach(() => { keys.clear(); vi.clearAllMocks(); });
  afterAll(async () => {
    if (!hasTestDb) return;
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function company(label: string, digests: number, config: Record<string, unknown> = { digest: true }) {
    const seed = await seedTenant(db, `soh09b-${label}`);
    tenants.push(seed.tenantId);
    const ids: string[] = [];
    for (let i = 0; i < digests; i++) {
      ids.push((await db.pipeline.create({ data: { id: randomUUID(), companyId: seed.companyId, name: `d${i}`, trigger: "SCHEDULED",
        schedule: "0 8 * * *", steps: [] as never, config: config as never } })).id);
    }
    return { ...seed, ids };
  }
  /** One tick of a new slot, system-scoped like the worker. */
  async function tick(pipelineId: string) {
    const { processScheduledTick } = await import("../../modules/pipeline/runner");
    slot += 60_000;
    return runWithoutTenant("test:soh-09-b", () => processScheduledTick(
      { name: "scheduled-run", data: { pipelineId }, timestamp: 1_000_000 + slot, opts: { delay: 0 } } as never));
  }
  const runsOf = (s: Seed) => db.run.count({ where: { tenantId: s.tenantId, trigger: "scheduled" } });
  const skips = async (s: Seed) => (await db.activityLog.findMany({ where: { tenantId: s.tenantId, action: "pipeline.schedule.skip" } }))
    .map(row => (row.details as { reason: string }).reason);

  it("parallel digests of one company never pass the daily cap together", async () => {
    const s = await company("cap", 6);
    await Promise.all(s.ids.map(tick));
    expect(await runsOf(s)).toBe(3);
    expect(await skips(s)).toEqual(["digest_company_cap", "digest_company_cap", "digest_company_cap"]);
    const meter = await db.usageMeter.findFirst({ where: { tenantId: s.tenantId, metric: "runs" } });
    expect(Number(meter?.value)).toBe(3);
  });

  it("two slots of one digest processed at the same instant start one run", async () => {
    const s = await company("slots", 1);
    await Promise.all([tick(s.ids[0]!), tick(s.ids[0]!), tick(s.ids[0]!)]);
    expect(await runsOf(s)).toBe(1);
  });

  it("a run insert does not wait for the schedule lock, which still excludes other holders", async () => {
    const { tenantTx } = await import("../../lib/db");
    const { lockSchedule } = await import("../../modules/pipeline/schedule-policy");
    const s = await company("fk", 1);
    const scope = { tenantId: s.tenantId, companyId: s.companyId, pipelineId: s.ids[0]! };
    let second = false;
    let waiting: Promise<unknown> | undefined;
    await runWithTenant(s.tenantId, () => tenantTx(async tx => {
      await lockSchedule(tx, scope);
      // Another connection, as in a manual start: with FOR UPDATE this insert would wait for this transaction.
      const insert = db.run.create({ data: { pipelineId: scope.pipelineId, tenantId: s.tenantId, workspaceId: s.companyId, status: "PENDING", trigger: "manual" } });
      expect(await Promise.race([insert.then(() => "inserted"), new Promise(resolve => setTimeout(resolve, 2_000, "blocked"))])).toBe("inserted");
      waiting = tenantTx(async other => { await lockSchedule(other, scope); second = true; });
      await new Promise(resolve => setTimeout(resolve, 200));
      expect(second).toBe(false);
    }));
    await waiting;
    expect(second).toBe(true);
  });

  it("the run carries the room read under the lock, tenant-bound", async () => {
    const s = await company("room", 1, { digest: { maxCostUsd: 4 } });
    await db.tenant.update({ where: { id: s.tenantId }, data: { monthlyBudgetUsd: "1.50" } });
    await tick(s.ids[0]!);
    expect(await db.run.findFirst({ where: { tenantId: s.tenantId }, select: { jobBudget: true } })).toEqual({ jobBudget: { maxUsd: 1.5 } });
  });

  it("another company's digests are not counted or blocked, and an ordinary schedule stays as before", async () => {
    const a = await company("a", 3);
    const b = await company("b", 1);
    const plain = await company("plain", 5, {});
    await Promise.all([...a.ids, ...b.ids, ...plain.ids].map(tick));
    expect([await runsOf(a), await runsOf(b), await runsOf(plain)]).toEqual([3, 1, 5]);
  });

  it("a skipped digest notifies the members of its company once", async () => {
    const s = await company("notice", 1, { digest: "hourly" });
    const member = randomUUID();
    const outsider = randomUUID();
    for (const id of [member, outsider]) await db.user.create({ data: { id, tenantId: s.tenantId, email: `${id}@example.invalid`, role: "MEMBER" } });
    await db.companyMember.create({ data: { tenantId: s.tenantId, userId: member, companyId: s.companyId, role: "MEMBER" } });
    await tick(s.ids[0]!);
    await tick(s.ids[0]!);
    await vi.waitFor(() => expect(notifyUser).toHaveBeenCalled());
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(notifyUser.mock.calls.map(c => (c as unknown[])[0])).toEqual([member]);
    expect(await runsOf(s)).toBe(0);
  });

  it("stores the ceiling on a manual or webhook run of its own tenant only", async () => {
    const { bindDigestCeiling } = await import("../../modules/digest/digest-run-budget");
    const s = await company("ceiling", 1, { digest: { maxCostUsd: 0.25 } });
    const peer = await company("peer", 0);
    const row = await db.run.create({ data: { id: randomUUID(), pipelineId: s.ids[0]!, tenantId: s.tenantId, workspaceId: s.companyId,
      status: "PENDING", trigger: "webhook:push", jobBudget: { maxUsd: 7, maxSteps: 2 } } });
    const loaded = () => ({ id: row.id, jobBudget: row.jobBudget, pipeline: { config: { digest: { maxCostUsd: 0.25 } } } });
    const stored = async () => (await db.run.findUnique({ where: { id: row.id } }))?.jobBudget;
    expect(await runWithTenant(peer.tenantId, () => bindDigestCeiling(loaded(), peer.tenantId))).toMatchObject({ reason: "digest_ceiling_not_stored" });
    expect(await stored()).toEqual({ maxUsd: 7, maxSteps: 2 });
    expect(await runWithoutTenant("test:soh-09-b", () => bindDigestCeiling(loaded(), s.tenantId))).toBeNull();
    expect(await stored()).toMatchObject({ maxUsd: 0.25, maxSteps: 2 });
  });

  /** The execution worker's own processor, with the step executor replaced: it records the budget stored when the step starts. */
  async function execute(s: Seed & { ids: string[] }, trigger: string) {
    const { initPipelineRunner } = await import("../../modules/pipeline/runner");
    vi.stubEnv("RUN_WORKER_ENABLED", "true");
    initPipelineRunner();
    vi.unstubAllEnvs();
    const run = await db.run.create({ data: { id: randomUUID(), pipelineId: s.ids[0]!, tenantId: s.tenantId, workspaceId: s.companyId, status: "PENDING", trigger } });
    const seen: unknown[] = [];
    executeStep.mockImplementation(async () => {
      seen.push((await db.run.findUnique({ where: { id: run.id } }))?.jobBudget);
      return { stepId: "s", status: "COMPLETED", reasoning: "r", output: {}, costUsd: 0.01, toolCallIds: [] };
    });
    await runWithoutTenant("test:soh-09-b", () => workers.get("pipeline-runs")!({ id: "j", data: { runId: run.id, tenantId: s.tenantId } }));
    return { seen, row: await db.run.findUniqueOrThrow({ where: { id: run.id } }) };
  }

  it("the runner bounds manual and webhook runs before their first step, and fails a malformed digest unrun", async () => {
    const steps = [{ name: "one", agentRole: "r", order: 0 }] as never;
    const s = await company("runner", 1, { digest: { maxCostUsd: 0.25 } });
    await db.pipeline.updateMany({ where: { companyId: s.companyId }, data: { steps } });
    for (const trigger of ["manual", "webhook:push"]) {
      const { seen, row } = await execute(s, trigger);
      expect(seen).toEqual([{ maxUsd: 0.25 }]);
      expect(row.status).toBe("COMPLETED");
    }
    const bad = await company("runner-bad", 1, { digest: "hourly" });
    await db.pipeline.updateMany({ where: { companyId: bad.companyId }, data: { steps } });
    const { seen, row } = await execute(bad, "manual");
    expect(seen).toEqual([]);
    expect(row).toMatchObject({ status: "FAILED", error: "Digest settings are invalid; nothing was run." });
  });

  it("a step rerun is held to the ceiling although it never passes the runner", async () => {
    const { env } = await import("../../config/env");
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    const s = await company("rerun", 1, { digest: { maxCostUsd: 0.25 } });
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: s.tenantId, email: userId + "@example.invalid", role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: s.tenantId, userId, companyId: s.companyId, role: "MEMBER" } });
    const agent = await db.agent.create({ data: { companyId: s.companyId, name: "a", role: "r", systemPrompt: "" } });
    const failed = async (costUsd: string) => {
      const run = await db.run.create({ data: { id: randomUUID(), pipelineId: s.ids[0]!, tenantId: s.tenantId, workspaceId: s.companyId,
        status: "FAILED", trigger: "manual", costUsd, ownerUserId: userId } });
      const step = await db.runStep.create({ data: { runId: run.id, agentId: agent.id, name: "one", stepIndex: 0, reasoning: "x", status: "FAILED" } });
      return { run, step };
    };
    const app = express();
    app.use(express.json(), runRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const token = "Bearer " + jwt.sign({ tenantId: s.tenantId, userId, role: "ADMIN" }, env.JWT_SECRET);
      const base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
      const rerun = async (stepId: string) =>
        (await fetch(base + "/steps/" + stepId + "/rerun", { method: "POST", headers: { Authorization: token } })).status;
      executeStep.mockResolvedValue({ stepId: "s", status: "COMPLETED", reasoning: "r", output: {}, costUsd: 0, toolCallIds: [] });
      const fresh = await failed("0.10");
      expect(await rerun(fresh.step.id)).toBe(200);
      expect(await db.run.findUnique({ where: { id: fresh.run.id }, select: { jobBudget: true } })).toEqual({ jobBudget: { maxUsd: 0.25 } });
      expect(executeStep).toHaveBeenCalledTimes(1);
      const spent = await failed("0.25");
      expect(await rerun(spent.step.id)).toBe(409);
      expect(executeStep).toHaveBeenCalledTimes(1);
      expect((await db.runStep.findUnique({ where: { id: spent.step.id } }))?.status).toBe("FAILED");
    } finally {
      server.close();
    }
  });

  it("only an admin member marks a digest, with a schedule it can keep, and the change is audited", async () => {
    const { env } = await import("../../config/env");
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { errorHandler } = await import("../../middleware/error");
    const s = await company("route", 1, { keep: 1 });
    const id = s.ids[0]!;
    const user = async (role: "ADMIN" | "MEMBER", tenantId: string, companyId?: string) => {
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role } });
      if (companyId) await db.companyMember.create({ data: { tenantId, userId, companyId, role: "MEMBER" } });
      return "Bearer " + jwt.sign({ tenantId, userId, role }, env.JWT_SECRET);
    };
    const peer = await company("route-peer", 0);
    const admin = await user("ADMIN", s.tenantId, s.companyId);
    const app = express();
    app.use(express.json(), pipelineRouter, errorHandler);
    const server = app.listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const patch = async (token: string, body: unknown, pipeline = id) => (await fetch(`${url}${pipeline}/digest`, {
        method: "PATCH", headers: { Authorization: token, "Content-Type": "application/json" }, body: JSON.stringify(body) })).status;
      const config = async () => (await db.pipeline.findUnique({ where: { id } }))?.config;

      expect(await patch(await user("MEMBER", s.tenantId, s.companyId), { enabled: true })).toBe(403);
      expect(await patch(await user("ADMIN", peer.tenantId, peer.companyId), { enabled: true })).toBe(404);
      expect(await patch(await user("ADMIN", s.tenantId), { enabled: true })).toBe(404); // not a member of the company
      for (const bad of [{}, { enabled: true, maxCostUsd: -1 }, { enabled: true, maxCostUsd: "1" }, { enabled: true, every: 1 }, { enabled: false, maxCostUsd: 1 }]) {
        expect(await patch(admin, bad), JSON.stringify(bad)).toBe(400);
      }
      expect(await patch(admin, { enabled: true }, s.pipelineId)).toBe(409); // MANUAL
      await db.pipeline.update({ where: { id }, data: { schedule: "0 * * * *" } });
      expect(await patch(admin, { enabled: true })).toBe(400);
      expect(await config()).toEqual({ keep: 1 });

      await db.pipeline.update({ where: { id }, data: { schedule: "0 8 * * *" } });
      expect(await patch(admin, { enabled: true, maxCostUsd: 0.5 })).toBe(200);
      expect(await config()).toEqual({ keep: 1, digest: { maxCostUsd: 0.5 } });
      expect(await patch(admin, { enabled: true })).toBe(200); // an omitted ceiling is kept
      expect(await config()).toEqual({ keep: 1, digest: { maxCostUsd: 0.5 } });
      await db.pipeline.update({ where: { id }, data: { pipelineType: "HIERARCHICAL" } });
      expect(await patch(admin, { enabled: true })).toBe(409);
      await db.pipeline.update({ where: { id }, data: { pipelineType: "SEQUENTIAL" } });
      expect(await patch(admin, { enabled: true, maxCostUsd: null })).toBe(200);
      expect(await config()).toEqual({ keep: 1, digest: true });
      // The ordinary edit cannot move a digest to a faster schedule; other edits and an allowed schedule pass.
      const edit = async (body: unknown) => (await fetch(url + id, {
        method: "PATCH", headers: { Authorization: admin, "Content-Type": "application/json" }, body: JSON.stringify(body) })).status;
      const schedule = async () => (await db.pipeline.findUnique({ where: { id } }))?.schedule;
      expect(await edit({ schedule: "*/5 * * * *" })).toBe(400);
      expect(await edit({ trigger: "SCHEDULED", schedule: "0 8,20 * * *" })).toBe(400);
      expect(await schedule()).toBe("0 8 * * *");
      expect(await edit({ name: "renamed" })).toBe(200);
      expect(await edit({ schedule: "30 7 * * 1-5" })).toBe(200);
      expect(await schedule()).toBe("30 7 * * 1-5");
      expect(await patch(admin, { enabled: false })).toBe(200);
      expect(await edit({ schedule: "*/5 * * * *" })).toBe(200); // no longer a digest
      expect(await config()).toEqual({ keep: 1 });
      expect((await db.activityLog.findMany({ where: { tenantId: s.tenantId, action: "pipeline.digest.update" }, orderBy: { createdAt: "asc" } })).map(r => r.details))
        .toEqual([{ enabled: true, maxCostUsd: 0.5 }, { enabled: true, maxCostUsd: 0.5 }, { enabled: true, maxCostUsd: null }, { enabled: false, maxCostUsd: null }]);
    } finally {
      server.close();
    }
  });
});
