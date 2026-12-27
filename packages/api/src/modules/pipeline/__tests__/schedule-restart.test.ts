import { randomUUID } from "node:crypto";
import { Queue, Worker, type Job } from "bullmq";
import IORedis from "ioredis";
import { describe, expect, it, vi } from "vitest";

const url = process.env.REDIS_TEST_URL;

// Use the production tick callback with manual BullMQ pulls to control exactly
// when a delayed job becomes active relative to boot reconciliation.
describe.skipIf(!url)("scheduled pipeline restart (Redis)", () => {
  it.each([
    ["worker", "2027-05-01T20:00:00Z", "2027-05-05T12:00:00Z"],
    ["reconcile", "2027-05-01T20:00:00Z", "2027-05-05T12:00:00Z"],
    // Cron reconciliation chooses the strictly next fire even at equality.
    ["worker", "2027-05-04T20:00:00Z", "2027-05-04T20:45:00Z"],
    ["reconcile", "2027-05-04T20:00:00Z", "2027-05-04T20:45:00Z"],
  ] as const)("%s first, registered %s, restarted %s admits the next slot once", async (first, registered, restart) => {
    const id = randomUUID();
    const pipeline = {
      id, schedule: "30 2 * * *", enabled: true, trigger: "SCHEDULED",
      companyId: "company", company: { tenantId: "tenant", status: "ACTIVE" },
    };
    const db = {
      pipeline: {
        findMany: async () => [pipeline], findUnique: async () => pipeline, update: async () => ({}),
        findFirst: async () => ({ config: {} }), // SOH-09 digest gate: not a digest
      },
      run: {
        findFirst: async () => null, create: vi.fn(async () => ({ id })),
        findUnique: async () => ({ pipeline }),
      },
      activityLog: { create: vi.fn() },
      $queryRaw: async () => [{ failClosed: null }],
    };
    const claimQuota = vi.fn(async () => ({ claimed: true }));
    const redis = new IORedis(url!, { maxRetriesPerRequest: null, keyPrefix: id + ":" });
    const connection = new IORedis(url!, { maxRetriesPerRequest: null });
    const options = { connection: connection as any, prefix: id };
    const scheduleQueue = new Queue("pipeline-schedules", options);
    const runQueue = new Queue("pipeline-runs", options);
    const worker = new Worker(scheduleQueue.name, null, { ...options, autorun: false });
    const executor = new Worker(runQueue.name, null, { ...options, autorun: false });
    let tick!: (job: Job) => Promise<void>;
    vi.resetModules();
    vi.doMock("../../../lib/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
    vi.doMock("../../../lib/db", () => ({ prisma: db, tenantTx: (fn: (tx: unknown) => unknown) => fn(db) }));
    vi.doMock("../../billing/metering", () => ({ claimQuota }));
    vi.doMock("../../../lib/redis", () => ({ redis }));
    vi.doMock("../../../config/env", () => ({ env: { SCHEDULER_TZ: "Asia/Kathmandu" } }));
    vi.doMock("../../../lib/queue", () => ({
      runQueue, scheduleQueue,
      createWorker: (_: string, processor: typeof tick) => { tick = processor; },
    }));
    try {
      const { registerSchedule, initScheduledPipelines, initScheduledTickWorker } = await import("../runner");
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(registered));
      await registerSchedule(pipeline);
      vi.setSystemTime(new Date(restart));
      if (first === "reconcile") await initScheduledPipelines();
      initScheduledTickWorker();
      const pull = () => worker.getNextJob(id, { block: false });
      const overdue = await pull();
      if (first === "worker") {
        expect(overdue).toBeDefined();
        await tick(overdue!);
        expect(db.activityLog.create).toHaveBeenCalledWith(expect.objectContaining({
          data: expect.objectContaining({ details: expect.objectContaining({ reason: "missed_slot" }) }),
        }));
        await overdue!.moveToCompleted(null, id, false);
        await initScheduledPipelines();
      } else {
        expect(overdue).toBeUndefined();
      }
      expect(claimQuota).not.toHaveBeenCalled();
      expect(db.run.create).not.toHaveBeenCalled();
      expect(await runQueue.count()).toBe(0);
      expect(await scheduleQueue.getJobSchedulers()).toMatchObject([
        { next: Date.parse("2027-05-05T20:45:00Z") },
      ]);
      // Normal processing latency after boot must not discard this slot.
      vi.setSystemTime(new Date("2027-05-05T20:45:03Z"));
      const due = await pull();
      expect(due).toBeDefined();
      await Promise.all([tick(due!), tick(due!)]);
      await due!.moveToCompleted(null, id, false);
      expect(claimQuota).toHaveBeenCalledTimes(1);
      expect(db.run.create).toHaveBeenCalledTimes(1);
      expect(await runQueue.getWaiting()).toMatchObject([{
        name: "execute-run", data: { runId: id },
        opts: { attempts: 2, backoff: { type: "exponential", delay: 30_000 } },
      }]);

      const execute = () => executor.getNextJob(id, { block: false });
      const attempt = await execute();
      await attempt!.moveToFailed(new Error("transient"), id, false);
      vi.setSystemTime(Date.now() + 29_000);
      expect(await execute()).toBeUndefined();
      vi.setSystemTime(Date.now() + 1_000);
      const retry = await execute();
      expect(retry?.id).toBe(attempt!.id);
      await retry!.moveToFailed(new Error("terminal"), id, false);
      expect(await runQueue.getFailedCount()).toBe(1);
      expect(await runQueue.count()).toBe(0);
      expect(claimQuota).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
      await executor.close();
      await worker.close();
      for (const queue of [scheduleQueue, runQueue]) {
        await queue.obliterate({ force: true });
        await queue.close();
      }
      redis.disconnect();
      connection.disconnect();
    }
  }, 20_000);
});
