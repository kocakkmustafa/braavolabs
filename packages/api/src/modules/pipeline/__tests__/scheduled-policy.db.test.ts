import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithoutTenant } from "../../../lib/tenant-context";

const workers = vi.hoisted(() => new Map<string, (job: unknown) => Promise<void>>());
const add = vi.hoisted(() => vi.fn());
const quota = vi.hoisted(() => vi.fn());
const schedules = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/queue", () => ({
  runQueue: { add }, createWorker: (name: string, fn: (job: unknown) => Promise<void>) => workers.set(name, fn),
  scheduleQueue: { getJobSchedulers: schedules, upsertJobScheduler: vi.fn(), removeJobScheduler: vi.fn() },
}));
const push = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../services/push", async original => ({ ...await original<object>(), notifyUser: push }));
vi.mock("../../billing/metering", () => ({ claimQuota: quota, incrementMeter: vi.fn(), checkQuota: vi.fn() }));
bindEnvToTestDb();

it.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("binds admin policy and both worker paths to current scheduled attempts and both authenticated feeds", async () => {
  const key = randomUUID();
  vi.stubEnv("JWT_SECRET", key);
  vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
  vi.stubEnv("RUN_WORKER_ENABLED", "true");
  vi.stubEnv("SCHEDULE_FAILURE_POLICY", "false");
  const http = globalThis.fetch;
  const outbound = vi.fn(async () => { throw new Error("No provider traffic"); });
  vi.stubGlobal("fetch", outbound);
  const { pipelineRouter } = await import("../router");
  const { startupSchedulePolicy } = await import("../schedule-policy");
  const { initPipelineRunner, initScheduledTickWorker, runStandaloneWorker } = await import("../runner");
  const { errorHandler } = await import("../../../middleware/error");
  const { redis } = await import("../../../lib/redis");
  const db = makeClient();
  const app = express();
  app.use(express.json(), pipelineRouter, errorHandler);
  const server = app.listen(0, "127.0.0.1");
  const tenants: string[] = [];
  const signals = ["SIGTERM", "SIGINT"] as const;
  const original = new Set(signals.flatMap(signal => process.listeners(signal)));
  try {
    await once(server, "listening");
    const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
    const { tenantId, companyId, pipelineId } = await seedTenant(db, "policy");
    tenants.push(tenantId);
    schedules.mockResolvedValue([{ key: pipelineId, next: Date.now() + 60000 }]);
    const peer = await seedTenant(db, "foreign");
    tenants.push(peer.tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId, email: userId + "@example.invalid", role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId, userId, companyId: companyId, role: "MEMBER" } });
    const headers = { Authorization: "Bearer " + jwt.sign({ tenantId, userId, role: "OWNER" }, key), "Content-Type": "application/json" };
    const path = "/" + pipelineId + "/schedule/";
    const put = (failureThreshold: unknown, scheduleRevision: string | null = null, company = companyId) =>
      http(url + path + "failure-policy", { method: "PUT", headers, body: JSON.stringify({ companyId: company, failureThreshold, scheduleRevision }) });
    const post = async (action: string) => {
      expect((await http(url + path + action, { method: "POST", headers })).status).toBe(200);
    };
    const feed = async () => {
      const list = async (route: string) => {
        const res = await http(url + route + "?companyId=" + companyId, { headers });
        expect(res.status).toBe(200);
        expect(res.headers.get("cache-control")).toBe("private, no-store");
        const [row] = await res.json() as Array<{ id: string; companyId: string; enabled: boolean; nextRunAt?: string | null; scheduleRevision: string | null; pauseReason: string | null; failureThreshold: number | null }>;
        if (route === "/scheduled" && !row.enabled) expect(row.nextRunAt).toBeNull();
        expect(row.id).toBe(pipelineId);
        expect(row.companyId).toBe(companyId);
        expect(row).not.toHaveProperty("schedulePolicy");
        const { enabled, scheduleRevision, pauseReason, failureThreshold } = row;
        return { enabled, scheduleRevision, pauseReason, failureThreshold };
      };
      const scheduled = await list("/scheduled");
      expect(await list("/")).toEqual(scheduled);
      return scheduled;
    };
    const modify = (data: { name?: string; companyId?: string; lastRunAt?: Date }) =>
      db.pipeline.update({ where: { id: pipelineId }, data });
    await db.pipeline.update({ where: { id: pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 9 * * *" } });
    const fail = () => db.run.create({ data: {
      pipelineId, workspaceId: companyId, tenantId, trigger: "scheduled", status: "FAILED", completedAt: new Date(),
    } });
    const fire = (queue: string, job: unknown) => runWithoutTenant("worker:" + queue, () => workers.get(queue)!(job));
    expect(startupSchedulePolicy()).toBeUndefined();
    expect((await put(2)).status).toBe(404);
    vi.stubEnv("SCHEDULE_FAILURE_POLICY", "true");
    expect((await http(url + path + "failure-policy", { method: "PUT" })).status).toBe(401);
    for (const invalid of [0, -1, 1.2, "2", Number.MAX_SAFE_INTEGER + 1]) expect((await put(invalid)).status).toBe(400);
    expect((await put(2, null, peer.companyId)).status).toBe(404);
    expect((await http(url + "/scheduled?companyId=" + peer.companyId, { headers })).status).toBe(404);
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    expect((await put(2)).status).toBe(403);
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    await fail();
    expect((await feed()).failureThreshold).toBeNull();
    expect((await put(2)).status).toBe(200);
    expect((await put(1)).status).toBe(409);
    const initial = await feed();
    expect(initial.failureThreshold).toBe(2);
    expect(initial.scheduleRevision).toEqual(expect.any(String));
    const policy = startupSchedulePolicy();
    initPipelineRunner(policy);
    initScheduledTickWorker(policy);
    const first = await fail();
    await fire("pipeline-runs", { data: { runId: first.id, tenantId, threshold: 1 } });
    expect(await feed()).toEqual(initial);
    await modify({ lastRunAt: new Date() });
    expect(await feed()).toEqual(initial);
    const second = await fail();
    const replay = () => fire("pipeline-runs", { data: { runId: second.id, tenantId } });
    await Promise.all([replay(), replay()]);
    const paused = await feed();
    expect(paused).toMatchObject({ enabled: false, pauseReason: "consecutive_failures" });
    expect(paused.scheduleRevision).not.toBe(initial.scheduleRevision);
    // Only a person starts it again: the members of its company are told once per pause, nobody else is.
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(1));
    expect(push).toHaveBeenLastCalledWith(userId, "risk", expect.objectContaining({
      data: { kind: "company", id: companyId, pipelineId },
      localized: { title: "push.schedulePausedTitle", body: "push.schedulePausedBody" },
    }));
    const audits = await db.activityLog.findMany({ where: { tenantId, action: "pipeline.schedule.pause", resourceId: pipelineId } });
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toMatchObject({ companyId, scheduleRevision: paused.scheduleRevision, threshold: 2 });
    expect((await put(1, initial.scheduleRevision)).status).toBe(409);
    await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
    expect((await http(url + path + "resume", { method: "POST", headers })).status).toBe(403);
    expect((await http(url + path + "pause", { method: "POST", headers })).status).toBe(403);
    expect((await http(url + "/" + pipelineId, { method: "PATCH", headers, body: JSON.stringify({ name: "bypass" }) })).status).toBe(403);
    expect(await feed()).toEqual(paused);
    await db.user.update({ where: { id: userId }, data: { role: "ADMIN" } });
    await post("pause");
    expect(await feed()).toMatchObject({ enabled: false, pauseReason: null });
    await post("resume");
    await replay();
    const resumed = await feed();
    expect(resumed).toMatchObject({ enabled: true, pauseReason: null });
    expect(resumed.scheduleRevision).not.toBe(paused.scheduleRevision);
    expect((await put(1, resumed.scheduleRevision)).status).toBe(200);
    workers.clear();
    runStandaloneWorker(undefined, policy);
    await fail();
    await fire("pipeline-schedules", { name: "scheduled-run", data: { pipelineId }, timestamp: Date.now(), opts: { delay: 0 } });
    expect(quota).not.toHaveBeenCalled();
    expect(await feed()).toMatchObject({ enabled: false, pauseReason: "consecutive_failures" });
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(2));
    await modify({ name: "edited" });
    expect(await feed()).toMatchObject({ enabled: false, pauseReason: null });
    await post("resume");
    const last = await fail();
    await fire("pipeline-runs", { data: { runId: last.id, tenantId } });
    expect((await feed()).pauseReason).toBe("consecutive_failures");
    await vi.waitFor(() => expect(push).toHaveBeenCalledTimes(3));
    const other = await db.company.create({ data: { tenantId, name: "Other", slug: randomUUID(), status: "ACTIVE" } });
    await db.companyMember.create({ data: { tenantId, userId, companyId: other.id, role: "MEMBER" } });
    const extra = await db.pipeline.create({ data: {
      companyId: other.id, name: "second", trigger: "SCHEDULED", schedule: "0 10 * * *",
    } });
    for (const route of ["/scheduled"]) {
      const rows = await (await http(url + route, { headers })).json() as Array<{ id: string; pauseReason: string | null }>;
      expect(rows.map(r => r.id).sort()).toEqual([pipelineId, extra.id].sort());
      expect(rows.find(r => r.id === pipelineId)?.pauseReason).toBe("consecutive_failures");
      expect(rows.find(r => r.id === extra.id)?.pauseReason).toBeNull();
    }
    const scoped = await http(url + "/?companyId=" + other.id, { headers });
    expect((await scoped.json() as Array<{ id: string }>).map(r => r.id)).toEqual([extra.id]);
    await modify({ companyId: other.id });
    await modify({ companyId });
    const moved = await feed();
    expect(moved).toMatchObject({ failureThreshold: null, pauseReason: null });
    expect((await put(2, moved.scheduleRevision)).status).toBe(200);
    expect((await put(null, (await feed()).scheduleRevision)).status).toBe(200);
    expect((await feed()).failureThreshold).toBeNull();
    expect(add).not.toHaveBeenCalled();
    const updated = (await feed()).scheduleRevision;
    const writes = await Promise.all([put(1, updated), put(2, updated)]);
    expect(writes.map(r => r.status).sort()).toEqual([200, 409]);
    await post("resume");
    const tick = (timestamp: number) => fire("pipeline-schedules", {
      name: "scheduled-run", data: { pipelineId }, timestamp, opts: { delay: 0 },
    });
    const time = Date.now() + 1000;
    const metering = await vi.importActual<typeof import("../../billing/metering")>("../../billing/metering");
    const meter = () => db.usageMeter.count({ where: { tenantId, metric: "runs" } });
    quota.mockImplementationOnce(async (...args: Parameters<typeof metering.claimQuota>) => {
      expect(args[2]).toBeDefined();
      await metering.claimQuota(...args);
      throw new Error("simulated rollback");
    });
    await expect(tick(time)).rejects.toThrow("simulated rollback");
    expect(await meter()).toBe(0);
    expect(add).not.toHaveBeenCalled();
    // Two independent schedules in the same tenant compete for the same meter.
    let release!: () => void;
    const both = new Promise<void>(resolve => { release = resolve; });
    let arrived = 0;
    quota.mockImplementation(async (...args: Parameters<typeof metering.claimQuota>) => {
      if (++arrived === 2) release();
      await both;
      return metering.claimQuota(...args);
    });
    add.mockResolvedValue({ id: "synthetic" });
    await Promise.all([tick(time + 1), fire("pipeline-schedules", {
      name: "scheduled-run", data: { pipelineId: extra.id }, timestamp: time + 1, opts: { delay: 0 },
    })]);
    expect(add).toHaveBeenCalledTimes(2);
    expect(await meter()).toBe(1);
    expect((await db.usageMeter.findFirstOrThrow({ where: { tenantId, metric: "runs" } })).value).toBe(2);
    expect(await db.run.count({ where: { tenantId, trigger: "scheduled", status: "PENDING" } })).toBe(2);
    const pending = await db.run.findFirstOrThrow({
      where: { pipelineId, tenantId, status: "PENDING" }, include: { scheduleAttempt: true },
    });
    expect(pending.scheduleAttempt?.revision).toBe((await feed()).scheduleRevision);
    expect(outbound).not.toHaveBeenCalled();
  } finally {
    for (const signal of signals) for (const listener of process.listeners(signal)) {
      if (!original.has(listener)) process.off(signal, listener);
    }
    server.close();
    redis.disconnect();
    await dropTenants(db, tenants);
    await db.$disconnect();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
}, 30000);
