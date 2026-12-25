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

  /** Until the write under test really waits for the locked run, so that it compares with what the other transaction leaves behind. */
  const untilItWaits = async () => {
    for (let n = 0; ; n++) {
      const [{ waiting }] = await db.$queryRaw<{ waiting: number }[]>`
        SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE 'UPDATE%runs%cost_usd%'`;
      if (waiting > 0) return;
      if (n > 200) throw new Error("the second writer never waited");
      await new Promise((r) => setTimeout(r, 25));
    }
  };

  it.each([{ first: 5, second: 3 }, { first: 3, second: 5 }])("two writers at once: $second waits for $first and the higher one stays", async ({ first, second }) => {
    let late!: Promise<void>;
    await db.$transaction(async (tx) => {
      await tx.run.update({ where: { id: claim.runId }, data: { costUsd: first } });
      late = write(claim, second);
      await untilItWaits();
    }, { timeout: 20_000 });
    await late;
    expect(await cost()).toBe(5);
  }, 30_000);

  it("with a run owner: a write that waits while another worker takes the run changes nothing", async () => {
    const { runAsOwner } = await import("../../modules/run/owner-context");
    const { ownerFence: fence } = await db.run.findUniqueOrThrow({ where: { id: claim.runId } });
    const owner = { tenantId: seed.tenantId, runId: claim.runId, fence, takenOver: false };
    await runAsOwner(owner, () => write(claim, 1));
    expect(await cost()).toBe(1);
    let late!: Promise<void>;
    await db.$transaction(async (tx) => {
      // Only the number of the owner changes: the manager's row still looks as before.
      await tx.run.update({ where: { id: claim.runId }, data: { ownerFence: { increment: 1 } } });
      late = runAsOwner(owner, () => write(claim, 9));
      await untilItWaits();
    }, { timeout: 20_000 });
    await late;
    expect(await cost()).toBe(1);
  }, 30_000);

  it.each(["answer", "failure"] as const)("the end of the run (%s) never lowers what it already shows", async (kind) => {
    const { closeManagerDispatch } = await import("../../modules/pipeline/manager-close");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const manager = await db.agent.create({ data: { companyId: seed.companyId, name: "Manager", role: "manager", systemPrompt: "s" } });
    await db.runStep.update({ where: { id: claim.managerStepId }, data: { agentId: manager.id } });
    await write(claim, 2.75);
    const landed = await runWithTenant(seed.tenantId, () => closeManagerDispatch({
      runId: claim.runId, tenantId: seed.tenantId, managerId: manager.id, id: claim.managerStepId, startedAt: claim.managerStartedAt,
      costUsd: 2.6, promptTokens: null, completionTokens: null, outcome: kind === "answer" ? { kind, text: "done" } : { kind, error: "no" },
    }));
    expect(landed).toBe(true);
    expect(await cost()).toBe(2.75);
  });

  it("writes nothing for another tenant, for a manager that lost its row, or once that row is parked", async () => {
    await write({ ...claim, tenantId: other.tenantId }, 9);
    await write({ ...claim, managerStartedAt: new Date(claim.managerStartedAt.getTime() - 1) }, 9);
    await db.runStep.update({ where: { id: claim.managerStepId }, data: { status: "PENDING" } });
    await write(claim, 9);
    expect(await cost()).toBe(0);
  });
});
