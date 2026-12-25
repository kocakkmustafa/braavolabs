// GUV-03: the live cost of a manager run (step-cost.ts writeManagerRunCostFloor), with every switch off: raise only, own claim, own tenant.
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("the live cost of a manager run (real PostgreSQL)", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let write: typeof import("../../modules/pipeline/step-cost").writeManagerRunCostFloor;
  let claim: { runId: string; tenantId: string; managerStepId: string; managerStartedAt: Date };
  const cost = async () => Number((await db.run.findUniqueOrThrow({ where: { id: claim.runId } })).costUsd ?? 0);

  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "mgrcost");
    other = await seedTenant(db, "mgrcost2");
    const { writeManagerRunCostFloor } = await import("../../modules/pipeline/step-cost");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    write = (o, usd) => runWithoutTenant("worker:pipeline-runs", () => writeManagerRunCostFloor(o, usd)); // as the worker calls it
  }, 60_000);
  afterAll(async () => { await dropTenants(db, [seed.tenantId, other.tenantId]); await db.$disconnect(); });
  beforeEach(async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const managerStartedAt = new Date();
    const step = await db.runStep.create({ data: { runId, stepIndex: 0, name: "manager:dispatch", status: "RUNNING", reasoning: "r", startedAt: managerStartedAt } });
    claim = { runId, tenantId: seed.tenantId, managerStepId: step.id, managerStartedAt };
  });

  it("only raises, and refuses what is not an amount", async () => {
    for (const usd of [2, 1, 0, -1, NaN, Infinity]) await write(claim, usd);
    expect(await cost()).toBe(2);
    await write(claim, 2.5);
    expect(await cost()).toBe(2.5);
  });

  it.each([{ first: 5, second: 3 }, { first: 3, second: 5 }])("two writers at once: $second waits for $first and the higher one stays", async ({ first, second }) => {
    let late!: Promise<void>;
    await db.$transaction(async (tx) => {
      await tx.run.update({ where: { id: claim.runId }, data: { costUsd: first } });
      late = write(claim, second);
      // It really waits for this row, so what it compares with is the figure of the first one.
      for (let n = 0; ; n++) {
        const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`
          SELECT count(*)::int AS waiting FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%runs%'`;
        if (waiting > 0) break;
        if (n > 200) throw new Error("the second writer never waited");
        await new Promise((r) => setTimeout(r, 25));
      }
    }, { timeout: 20_000 });
    await late;
    expect(await cost()).toBe(5);
  }, 30_000);

  it("writes nothing for another tenant, for a manager that lost its row, or once that row is parked", async () => {
    await write({ ...claim, tenantId: other.tenantId }, 9);
    await write({ ...claim, managerStartedAt: new Date(claim.managerStartedAt.getTime() - 1) }, 9);
    await db.runStep.update({ where: { id: claim.managerStepId }, data: { status: "PENDING" } });
    await write(claim, 9);
    expect(await cost()).toBe(0);
  });
});
