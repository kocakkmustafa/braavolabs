// OTO-04 on a real database: the routes that set and show the zone, who may, and what the database does with zone and mark.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithoutTenant } from "../../../lib/tenant-context";

const upsert = vi.hoisted(() => vi.fn());
vi.mock("../../../lib/queue", () => ({
  runQueue: { add: vi.fn() }, createWorker: vi.fn(),
  scheduleQueue: { getJobSchedulers: vi.fn(async () => []), upsertJobScheduler: upsert, removeJobScheduler: vi.fn() },
}));
bindEnvToTestDb();

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("the clock of a schedule (database)", () => {
  const key = randomUUID() + randomUUID();
  const tenants: string[] = [];
  let db: ReturnType<typeof makeClient>, server: ReturnType<ReturnType<typeof express>["listen"]>, url: string;
  let clock: typeof import("../schedule-clock");

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    const { pipelineRouter } = await import("../router");
    const { errorHandler } = await import("../../../middleware/error");
    clock = await import("../schedule-clock");
    db = makeClient();
    server = express().use(express.json(), pipelineRouter, errorHandler).listen(0, "127.0.0.1");
    await once(server, "listening");
    url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  }, 60_000);
  afterEach(() => { vi.stubEnv("SCHEDULE_TIME_ZONES", "false"); vi.stubEnv("SCHEDULE_FAILURE_POLICY", "false"); upsert.mockClear(); });
  afterAll(async () => {
    vi.unstubAllEnvs();
    if (!db) return;
    await dropTenants(db, tenants);
    await db.$disconnect();
    server.close();
  });

  async function workspace() {
    const seed = await seedTenant(db, "clock");
    tenants.push(seed.tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: userId + "@example.invalid", role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, userId, companyId: seed.companyId, role: "MEMBER" } });
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 9 * * *" } });
    const headers = { Authorization: "Bearer " + jwt.sign({ tenantId: seed.tenantId, userId, role: "ADMIN" }, key), "Content-Type": "application/json" };
    const call = async (method: string, path: string, body?: unknown) => {
      const res = await fetch(url + path, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
      return { status: res.status, body: await res.json() as any };
    };
    const row = () => db.pipeline.findUniqueOrThrow({ where: { id: seed.pipelineId } });
    return { ...seed, call, row, path: "/" + seed.pipelineId };
  }
  const zoneAsked = () => upsert.mock.calls.map(([id, repeat]) => [id, repeat.tz]);

  it("sets, shows and clears the zone of one schedule, and the scheduler gets it", async () => {
    vi.stubEnv("SCHEDULE_TIME_ZONES", "true");
    const w = await workspace();
    const server = { timeZone: "UTC", ownTimeZone: null, serverTimeZone: "UTC", missedAt: null };
    const tokyo = { ...server, timeZone: "Asia/Tokyo", ownTimeZone: "Asia/Tokyo" };
    expect((await w.call("GET", w.path)).body.scheduleClock).toEqual(server);
    const saved = await w.call("PATCH", w.path, { timeZone: "Asia/Tokyo" });
    expect(saved).toMatchObject({ status: 200, body: { schedule: "0 9 * * *", scheduleClock: tokyo } });
    expect(zoneAsked()).toEqual([[w.pipelineId, "Asia/Tokyo"]]);
    for (const path of ["/?companyId=" + w.companyId, "/scheduled"]) {
      const { body: [row] } = await w.call("GET", path);
      expect(row.scheduleClock).toEqual(tokyo);
      for (const column of ["scheduleTimeZone", "scheduleMissedAt"]) expect(row).not.toHaveProperty(column);
    }
    // Other edits and a resume keep it.
    await w.call("PATCH", w.path, { name: "Renamed" });
    await w.call("POST", w.path + "/schedule/resume");
    expect(zoneAsked().slice(1)).toEqual([[w.pipelineId, "Asia/Tokyo"], [w.pipelineId, "Asia/Tokyo"]]);
    expect((await w.call("PATCH", w.path, { timeZone: null })).body.scheduleClock).toEqual(server);
    expect((await w.row()).scheduleTimeZone).toBeNull();
    expect(zoneAsked().at(-1)).toEqual([w.pipelineId, "UTC"]);

    const made = await w.call("POST", "/", { companyId: w.companyId, name: "New", trigger: "SCHEDULED", schedule: "0 9 * * *", timeZone: "Europe/Berlin", steps: [] });
    expect(made).toMatchObject({ status: 201, body: { scheduleClock: { timeZone: "Europe/Berlin" } } });
    expect(zoneAsked().at(-1)).toEqual([made.body.id, "Europe/Berlin"]);
  });

  it("refuses an unknown zone, one without a schedule, and a workspace of somebody else; nothing is written", async () => {
    vi.stubEnv("SCHEDULE_TIME_ZONES", "true");
    const w = await workspace(), other = await workspace();
    expect(await w.call("PATCH", w.path, { name: "x", timeZone: "+03:00" })).toMatchObject({ status: 400, body: { code: "schedule_time_zone_unknown" } });
    expect(await w.call("PATCH", w.path, { trigger: "MANUAL", timeZone: "Asia/Tokyo" })).toMatchObject({ status: 400, body: { code: "schedule_time_zone_unscheduled" } });
    expect((await other.call("PATCH", w.path, { timeZone: "Asia/Tokyo" })).status).toBe(404);
    expect(await w.row()).toMatchObject({ name: "P-clock", trigger: "SCHEDULED", scheduleTimeZone: null });
    expect(upsert).not.toHaveBeenCalled();
  });

  it("switched off: refuses a zone, shows no clock and still runs in the one that was stored", async () => {
    const w = await workspace();
    expect(await w.call("PATCH", w.path, { timeZone: "Asia/Tokyo" })).toMatchObject({ status: 400, body: { code: "schedule_time_zone_off" } });
    await db.pipeline.update({ where: { id: w.pipelineId }, data: { scheduleTimeZone: "Asia/Tokyo" } });
    const saved = await w.call("PATCH", w.path, { name: "y" });
    for (const key of ["scheduleClock", "scheduleTimeZone", "scheduleMissedAt"]) expect(saved.body).not.toHaveProperty(key);
    expect(zoneAsked()).toEqual([[w.pipelineId, "Asia/Tokyo"]]);
  });

  it("marks the newest missed start only, in the own workspace, and never while switched off", async () => {
    const w = await workspace(), other = await workspace();
    const scope = { tenantId: w.tenantId, pipelineId: w.pipelineId };
    const mark = (time: string, where = scope) => runWithoutTenant("test:oto-04", () => clock.markMissed(where, Date.parse(time)));
    await mark("2027-01-01T09:00:00Z");
    expect((await w.row()).scheduleMissedAt).toBeNull();
    vi.stubEnv("SCHEDULE_TIME_ZONES", "true");
    await mark("2027-01-02T09:00:00Z", { ...scope, tenantId: other.tenantId });
    expect((await w.row()).scheduleMissedAt).toBeNull();
    await mark("2027-01-02T09:00:00Z");
    await mark("2027-01-01T09:00:00Z");
    expect((await w.call("GET", w.path)).body.scheduleClock.missedAt).toBe("2027-01-02T09:00:00.000Z");
    expect((await other.row()).scheduleMissedAt).toBeNull();
  });

  it("a new zone starts the count of failures anew, a mark does not", async () => {
    vi.stubEnv("SCHEDULE_TIME_ZONES", "true");
    vi.stubEnv("SCHEDULE_FAILURE_POLICY", "true");
    const w = await workspace();
    await w.call("PUT", w.path + "/schedule/failure-policy", { companyId: w.companyId, failureThreshold: 2, scheduleRevision: null });
    const revision = async () => (await db.schedulePolicy.findUniqueOrThrow({ where: { pipelineId: w.pipelineId } })).revision;
    const first = await revision();
    await runWithoutTenant("test:oto-04", () => clock.markMissed({ tenantId: w.tenantId, pipelineId: w.pipelineId }, Date.now()));
    expect((await w.row()).scheduleMissedAt).not.toBeNull();
    expect(await revision()).toBe(first);
    expect((await w.call("PATCH", w.path, { timeZone: "Asia/Tokyo" })).status).toBe(200);
    expect(await revision()).not.toBe(first);
  });
});
