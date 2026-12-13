/**
 * YENI-49 r2: the orphan sweeper on REAL Postgres + a real queue, with JOB_STATE_DUAL_WRITE OFF (the production default).
 * A worker that died leaves a RUNNING run whose heartbeat stops; once it is stale the sweeper must re-queue it ONCE, without
 * refreshing heartbeat_at (the orphan must not look alive), and a second sweeper with an old candidate list must not queue
 * it again. Skips unless TEST_DATABASE_URL and TEST_REDIS_URL are set.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const d = hasTestDb && TEST_REDIS_URL ? describe : describe.skip;
const STALE = 60_000;

d("orphan sweeper, flag OFF (real Postgres + queue)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let release: () => Promise<void>;
  let sweep: typeof import("../../modules/run/orphan-sweeper").runOrphanSweep;
  let queue: typeof import("../../lib/queue").runQueue;

  beforeAll(async () => {
    release = await acquireRealQueueLock(TEST_REDIS_URL!);
    delete process.env.JOB_STATE_DUAL_WRITE;
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "orphansweep");
    ({ runOrphanSweep: sweep } = await import("../../modules/run/orphan-sweeper"));
    ({ runQueue: queue } = await import("../../lib/queue"));
  }, 300_000);
  afterAll(async () => {
    const jobs = await queue.getJobs(["waiting", "delayed", "active", "prioritized"], 0, 200).catch(() => []);
    for (const j of jobs) {
      if ((j?.data as { tenantId?: string } | undefined)?.tenantId === seed.tenantId) await j.remove().catch(() => undefined);
    }
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
    await release?.();
  }, 120_000);

  const jobsFor = async (runId: string) =>
    (await queue.getJobs(["waiting", "delayed", "active", "prioritized"], 0, 500)).filter((j) => (j?.data as { runId?: string })?.runId === runId);
  const state = async (id: string) =>
    (await db.$queryRaw<Array<{ owner: string | null; age_ms: number | null }>>`
      SELECT owner_worker_id AS owner, (EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - heartbeat_at)) * 1000)::float8 AS age_ms FROM runs WHERE id = ${id}`)[0]!;

  it("(b) orphan RUNNING run (heartbeat 300 s stale, flag off): re-queued exactly once after the threshold, heartbeat NOT refreshed; a fresh run is untouched; a second sweep queues nothing", async () => {
    const orphan = await seedRun(db, seed, "RUNNING");
    const fresh = await seedRun(db, seed, "RUNNING");
    await db.$executeRaw`UPDATE runs SET owner_worker_id = 'DEAD', heartbeat_at = (now() AT TIME ZONE 'UTC') - interval '300 seconds', updated_at = (now() AT TIME ZONE 'UTC') - interval '300 seconds' WHERE id = ${orphan}`;
    await db.$executeRaw`UPDATE runs SET owner_worker_id = 'LIVE', heartbeat_at = (now() AT TIME ZONE 'UTC') - interval '5 seconds', updated_at = (now() AT TIME ZONE 'UTC') - interval '300 seconds' WHERE id = ${fresh}`;

    const first = await sweep({ tenantId: seed.tenantId, staleMs: STALE });
    expect(first).toMatchObject({ scanned: 1, requeued: 1, skipped: 0, errors: 0 });
    expect(await jobsFor(orphan)).toHaveLength(1);
    expect(await jobsFor(fresh)).toHaveLength(0);
    const after = await state(orphan);
    expect(after.owner).toBeNull();
    expect(after.age_ms).toBeGreaterThan(290_000); // heartbeat untouched: the orphan does not look alive
    expect((await state(fresh)).owner).toBe("LIVE");

    // a second sweeper right after: the row was handled (updated_at bumped), nothing is queued again
    const second = await sweep({ tenantId: seed.tenantId, staleMs: STALE });
    expect(second.requeued).toBe(0);
    expect(await jobsFor(orphan)).toHaveLength(1);
  });
});
