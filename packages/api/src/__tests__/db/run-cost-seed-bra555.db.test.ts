/**
 * BRA-555 (residuals of the run-total seed): real Postgres, no scripted loop.
 *  - retry gate: the start-of-pass figure the gate measures (`readRunCostSeed` + `startOfPassUsd`) never counts a step row of a run of
 *    another tenant (the tenant filter of the sum is what is under test: it runs with NO tenant binding, so RLS cannot hide the row).
 *  - past the 500-row cap the PENDING / RUNNING rows are kept (finished rows are the ones dropped), deterministically.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;

d("BRA-555: run cost seed (tenant filter, row cap order)", () => {
  let db: PrismaClient;
  let a: Seed;
  let b: Seed;
  let readRunCostSeed: typeof import("../../modules/pipeline/step-cost").readRunCostSeed;
  let startOfPassUsd: typeof import("../../modules/pipeline/step-cost").startOfPassUsd;
  let runWithoutTenant: typeof import("../../lib/tenant-context").runWithoutTenant;
  const base = { reasoning: "", input: {} as never, startedAt: new Date() };

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    a = await seedTenant(db, "seed555a");
    b = await seedTenant(db, "seed555b");
    ({ readRunCostSeed, startOfPassUsd } = await import("../../modules/pipeline/step-cost"));
    ({ runWithoutTenant } = await import("../../lib/tenant-context"));
  });
  afterAll(async () => {
    await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
  });
  const seedOf = (runId: string, tenantId: string) => runWithoutTenant("test", () => readRunCostSeed(runId, tenantId));

  it("retry gate: another tenant's id on a run reads 0 and counts no row; the owner's id reads the rows (the figure the gate uses)", async () => {
    const runA = await seedRun(db, a, "FAILED");
    await db.runStep.create({ data: { ...base, runId: runA, stepIndex: 0, name: "x", status: "FAILED", costUsd: 4, completedAt: new Date() } });
    await db.runStep.create({ data: { ...base, runId: runA, stepIndex: 1, name: "y", status: "COMPLETED", costUsd: 1.5, completedAt: new Date() } });
    const foreign = await seedOf(runA, b.tenantId);
    expect(foreign.totalUsd).toBe(0);
    expect(foreign.counted.size).toBe(0);
    expect(startOfPassUsd(0, foreign.totalUsd)).toBe(0); // the gate's start figure for a foreign tenant: nothing
    const own = await seedOf(runA, a.tenantId);
    expect(own.totalUsd).toBeCloseTo(5.5, 6);
    expect(startOfPassUsd(0, own.totalUsd)).toBeCloseTo(5.5, 6);
  });

  it("row cap: with more than 500 finished rows the PENDING and RUNNING rows are still in `counted` (the dropped ones are COMPLETED, by id)", async () => {
    const run = await seedRun(db, a, "RUNNING");
    const ids = Array.from({ length: 505 }, () => randomUUID()).sort();
    // finished rows get the SMALLEST ids on purpose: an id-ordered cap without the active-first rule would keep only them
    const finished = ids.slice(0, 505 - 2).map((id, i) => ({ ...base, id, runId: run, stepIndex: 10 + i, name: `c${i}`, status: "COMPLETED" as const, costUsd: 0.001, completedAt: new Date() }));
    const pendingId = ids[503];
    const runningId = ids[504];
    await db.runStep.createMany({ data: finished });
    await db.runStep.create({ data: { ...base, id: pendingId, runId: run, stepIndex: 1, name: "p", status: "PENDING", costUsd: 0.5 } });
    await db.runStep.create({ data: { ...base, id: runningId, runId: run, stepIndex: 2, name: "r", status: "RUNNING", costUsd: 0.25 } });
    const r = await seedOf(run, a.tenantId);
    expect(r.counted.get(pendingId)).toBeCloseTo(0.5, 6);
    expect(r.counted.get(runningId)).toBeCloseTo(0.25, 6);
    expect(r.counted.size).toBe(500); // capped
    const again = await seedOf(run, a.tenantId);
    expect([...again.counted.keys()].sort()).toEqual([...r.counted.keys()].sort()); // deterministic: the same rows are dropped every time
    expect(r.totalUsd).toBeCloseTo(503 * 0.001 + 0.75, 6); // the sum is not capped
  });
});
