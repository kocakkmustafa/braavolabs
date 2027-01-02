// OTO-04 on a real scheduler: each schedule starts at its own hour, and a start the server was not there for is marked, never made up.
import { randomUUID } from "node:crypto";
import { Queue, Worker, type Job } from "bullmq";
import IORedis from "ioredis";
import { afterEach, describe, expect, it, vi } from "vitest";

const url = process.env.REDIS_TEST_URL;
const open: Array<() => Promise<void>> = [];
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const close of open.splice(0)) await close();
});

async function world(zones: Array<string | null>, flag = "true") {
  const prefix = randomUUID();
  const rows = zones.map((scheduleTimeZone, at) => ({ id: `p${at}`, schedule: "0 9 * * *", scheduleTimeZone, enabled: true, trigger: "SCHEDULED",
    companyId: "company", company: { tenantId: "tenant", status: "ACTIVE" } }));
  const create = vi.fn(async () => ({ id: randomUUID() }));
  const marks: Array<[string, string]> = [];
  const db = {
    pipeline: {
      findMany: async () => rows, findUnique: async ({ where }: any) => rows.find(row => row.id === where.id), update: async () => ({}),
      findFirst: async () => ({ config: {} }),
      updateMany: async ({ where, data }: any) => { expect(where.company).toEqual({ tenantId: "tenant" }); marks.push([where.id, data.scheduleMissedAt.toISOString()]); },
    },
    run: { findFirst: async () => null, create, findUnique: async () => ({ pipeline: rows[0] }) },
    activityLog: { create: vi.fn() },
    $queryRaw: async () => [{ failClosed: null }],
  };
  const redis = new IORedis(url!, { maxRetriesPerRequest: null, keyPrefix: prefix + ":" });
  const connection = new IORedis(url!, { maxRetriesPerRequest: null });
  const options = { connection: connection as any, prefix };
  const scheduleQueue = new Queue("pipeline-schedules", options), runQueue = new Queue("pipeline-runs", options);
  const worker = new Worker(scheduleQueue.name, null, { ...options, autorun: false });
  let tick!: (job: Job) => Promise<void>;
  vi.resetModules();
  vi.stubEnv("SCHEDULE_TIME_ZONES", flag);
  vi.doMock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
  vi.doMock("../../../lib/db", () => ({ prisma: db, tenantTx: (fn: (tx: unknown) => unknown) => fn(db) }));
  vi.doMock("../../billing/metering", () => ({ claimQuota: async () => ({ claimed: true }) }));
  vi.doMock("../../../lib/redis", () => ({ redis }));
  vi.doMock("../../../config/env", () => ({ env: { SCHEDULER_TZ: "UTC" } }));
  vi.doMock("../../../lib/queue", () => ({ runQueue, scheduleQueue, createWorker: (_: string, processor: typeof tick) => { tick = processor; } }));
  const runner = await import("../runner");
  vi.useFakeTimers({ toFake: ["Date"] });
  open.push(async () => {
    await worker.close();
    for (const queue of [scheduleQueue, runQueue]) { await queue.obliterate({ force: true }); await queue.close(); }
    redis.disconnect(); connection.disconnect();
  });
  const pull = () => worker.getNextJob(prefix, { block: false });
  return { rows, db, create, marks, runner, redis, tick: (job: Job) => tick(job), pull,
    finish: (job: Job) => job.moveToCompleted(null, prefix, false),
    planned: async () => Object.fromEntries((await scheduleQueue.getJobSchedulers()).map(s => [s.key, new Date(s.next!).toISOString()])) };
}
const at = (time: string) => vi.setSystemTime(new Date(time));

describe.skipIf(!url)("the clock of a schedule (Redis)", () => {
  it("starts nine o'clock in two zones, before and after a change of the clocks", async () => {
    const w = await world(["Europe/Berlin", "Asia/Tokyo", null]);
    at("2027-03-27T12:00:00Z");
    for (const row of w.rows) await w.runner.registerSchedule(row);
    expect(await w.planned()).toEqual({ p0: "2027-03-28T07:00:00.000Z", p1: "2027-03-28T00:00:00.000Z", p2: "2027-03-28T09:00:00.000Z" });
    at("2027-10-30T12:00:00Z");
    for (const row of w.rows) await w.runner.registerSchedule(row);
    expect(await w.planned()).toEqual({ p0: "2027-10-31T08:00:00.000Z", p1: "2027-10-31T00:00:00.000Z", p2: "2027-10-31T09:00:00.000Z" });
  }, 20_000);

  it.each(["worker", "reconcile"])("marks the newest start it was down for and starts none of them (%s first)", async first => {
    const w = await world(["Europe/Berlin", "Asia/Tokyo"]);
    at("2027-03-26T12:00:00Z");
    for (const row of w.rows) await w.runner.registerSchedule(row);
    at("2027-03-29T03:00:00Z");
    if (first === "worker") {
      w.runner.initScheduledTickWorker();
      for (let job = await w.pull(); job; job = await w.pull()) { await w.tick(job); await w.finish(job); }
    }
    await w.runner.initScheduledPipelines();
    expect(w.marks.sort()).toEqual([["p0", "2027-03-28T07:00:00.000Z"], ["p1", "2027-03-29T00:00:00.000Z"]]);
    expect(w.create).not.toHaveBeenCalled();
    const reasons = w.db.activityLog.create.mock.calls.map(([row]: any) => row.data.details.reason);
    expect(reasons).toEqual(["missed_slot", "missed_slot"]);
    expect(await w.planned()).toEqual({ p0: "2027-03-29T07:00:00.000Z", p1: "2027-03-30T00:00:00.000Z" });
    // A second restart in time finds nothing missed.
    at("2027-03-29T04:00:00Z");
    await w.runner.initScheduledPipelines();
    expect(w.marks).toHaveLength(2);
  }, 20_000);

  it("reads the missed start by the clock the schedule had then, not by the one it has now", async () => {
    const w = await world(["Asia/Tokyo"]);
    at("2027-01-01T12:00:00Z");
    await w.runner.registerSchedule(w.rows[0]!);
    w.rows[0]!.scheduleTimeZone = "America/New_York";
    at("2027-01-03T03:00:00Z");
    await w.runner.initScheduledPipelines();
    expect(w.marks).toEqual([["p0", "2027-01-03T00:00:00.000Z"]]);
    expect(await w.planned()).toEqual({ p0: "2027-01-03T14:00:00.000Z" });
  }, 20_000);

  it("marks a start that Redis could not claim", async () => {
    const w = await world(["Asia/Tokyo"]);
    at("2027-01-01T12:00:00Z");
    await w.runner.registerSchedule(w.rows[0]!);
    w.runner.initScheduledTickWorker();
    at("2027-01-02T00:00:01Z");
    const job = await w.pull();
    vi.spyOn(w.redis, "set").mockRejectedValue(new Error("down"));
    await w.tick(job!);
    await w.finish(job!);
    expect(w.marks).toEqual([["p0", "2027-01-02T00:00:00.000Z"]]);
    expect(w.create).not.toHaveBeenCalled();
  }, 20_000);

  it("a start that happens, or happened already, is not marked", async () => {
    const w = await world(["Asia/Tokyo"]);
    at("2027-01-01T12:00:00Z");
    await w.runner.registerSchedule(w.rows[0]!);
    w.runner.initScheduledTickWorker();
    at("2027-01-02T00:00:01Z");
    const job = await w.pull();
    await w.tick(job!);
    await w.tick(job!); // delivered twice
    await w.finish(job!);
    expect(w.create).toHaveBeenCalledTimes(1);
    expect(w.marks).toEqual([]);
  }, 20_000);

  it("writes no mark while the switch is off; a stored zone counts all the same", async () => {
    const w = await world(["Asia/Tokyo"], "false");
    at("2027-01-01T12:00:00Z");
    await w.runner.registerSchedule(w.rows[0]!);
    at("2027-01-03T03:00:00Z");
    await w.runner.initScheduledPipelines();
    expect(w.marks).toEqual([]);
    expect(await w.planned()).toEqual({ p0: "2027-01-04T00:00:00.000Z" });
  }, 20_000);
});
