import { describe, it, expect, vi, afterAll } from "vitest";
import { Queue } from "bullmq";
import IORedis from "ioredis";

/**
 * BRA-117 — real BullMQ + real Redis. Skipped unless REDIS_TEST_URL is set
 * (e.g. REDIS_TEST_URL=redis://localhost:3291 against a throwaway redis-server).
 *   1. concurrency 2: two long jobs run at the same time.
 *   2. default concurrency 1: the second job waits for the first.
 *   3. closeWorkers() waits for an in-flight job to finish (no job loss).
 */
const url = process.env.REDIS_TEST_URL;

vi.mock("../logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe.skipIf(!url)("run worker with real Redis", () => {
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const conn = () => new IORedis(url!, { maxRetriesPerRequest: null });
  const queues: Queue[] = [];
  const mk = (name: string) => { const q = new Queue(name, { connection: conn() as any }); queues.push(q); return q; };

  async function load() {
    process.env.REDIS_URL = url!;
    vi.resetModules();
    return import("../queue");
  }

  afterAll(async () => { for (const q of queues) { await q.obliterate({ force: true }).catch(() => {}); await q.close(); } });

  it("concurrency 2 runs two jobs in parallel", async () => {
    const { createWorker, closeWorkers } = await load();
    const name = `t-par-${Date.now()}`; const q = mk(name);
    let active = 0, peak = 0;
    createWorker(name, async () => { active++; peak = Math.max(peak, active); await sleep(400); active--; }, { concurrency: 2 });
    await q.add("a", {}); await q.add("b", {});
    await sleep(1200);
    await closeWorkers();
    expect(peak).toBe(2);
  }, 15000);

  it("default concurrency 1 serialises jobs", async () => {
    const { createWorker, closeWorkers } = await load();
    const { resolveRunWorkerConcurrency } = await import("../worker-config");
    const name = `t-ser-${Date.now()}`; const q = mk(name);
    let active = 0, peak = 0;
    createWorker(name, async () => { active++; peak = Math.max(peak, active); await sleep(300); active--; }, { concurrency: resolveRunWorkerConcurrency(undefined) });
    await q.add("a", {}); await q.add("b", {});
    await sleep(1500);
    await closeWorkers();
    expect(peak).toBe(1);
  }, 15000);

  it("closeWorkers lets an in-flight job finish instead of dropping it", async () => {
    const { createWorker, closeWorkers } = await load();
    const name = `t-drain-${Date.now()}`; const q = mk(name);
    let started = false, finished = false;
    createWorker(name, async () => { started = true; await sleep(800); finished = true; });
    await q.add("a", {});
    while (!started) await sleep(20);
    await closeWorkers(10_000);
    expect(finished).toBe(true);
    expect(await q.getCompletedCount()).toBe(1);
  }, 20000);
});
