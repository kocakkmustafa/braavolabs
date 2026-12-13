/**
 * BRA-335 PR-1: `writeStepCostFloor` is the ONE write the failure and cut exits use. It only ever RAISES the cost on a row
 * (written = max(existing, new)), ignores an unreadable amount, and never touches another tenant's row.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const d = hasTestDb ? describe : describe.skip;

d("writeStepCostFloor", () => {
  let db: PrismaClient;
  let a: Seed;
  let b: Seed;
  let write: typeof import("../../modules/pipeline/step-cost").writeStepCostFloor;
  const mkStep = async (seed: Seed, cost: number | null) => {
    const runId = await seedRun(db, seed, "RUNNING");
    const row = await db.runStep.create({ data: { runId, stepIndex: 0, name: "s", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date(), ...(cost === null ? {} : { costUsd: cost }) } });
    return row.id;
  };
  const cost = async (id: string) => { const r = await db.runStep.findUniqueOrThrow({ where: { id } }); return r.costUsd === null ? null : Number(r.costUsd); };
  const run = async (tenantId: string, id: string, usd: unknown) => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(tenantId, () => write(id, tenantId, usd as number));
  };

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    a = await seedTenant(db, "floor-a");
    b = await seedTenant(db, "floor-b");
    ({ writeStepCostFloor: write } = await import("../../modules/pipeline/step-cost"));
  });
  afterAll(async () => {
    await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
  });

  it("raises an empty row and a lower row", async () => {
    const empty = await mkStep(a, null);
    await run(a.tenantId, empty, 0.3);
    expect(await cost(empty)).toBeCloseTo(0.3, 6);
    const low = await mkStep(a, 0.1);
    await run(a.tenantId, low, 0.25);
    expect(await cost(low)).toBeCloseTo(0.25, 6);
  });

  it("never lowers: a smaller or equal amount leaves the row as it is", async () => {
    const id = await mkStep(a, 0.5);
    await run(a.tenantId, id, 0.2);
    expect(await cost(id)).toBeCloseTo(0.5, 6);
    await run(a.tenantId, id, 0.5);
    expect(await cost(id)).toBeCloseTo(0.5, 6);
  });

  it("an unreadable amount (NaN, Infinity, negative, 0, a string, undefined) writes nothing: no 0 over an existing cost, no cost on an empty row", async () => {
    const full = await mkStep(a, 0.4);
    const empty = await mkStep(a, null);
    for (const bad of [Number.NaN, Infinity, -Infinity, -1, 0, "0.9", undefined, null]) {
      await run(a.tenantId, full, bad);
      await run(a.tenantId, empty, bad);
    }
    expect(await cost(full)).toBeCloseTo(0.4, 6);
    expect(await cost(empty)).toBeNull();
  });

  it("another tenant's row is never written, whatever the id", async () => {
    const mine = await mkStep(a, 0.1);
    await run(b.tenantId, mine, 9);
    expect(await cost(mine)).toBeCloseTo(0.1, 6);
    await run(a.tenantId, mine, 0.7);
    expect(await cost(mine)).toBeCloseTo(0.7, 6);
  });

  it("an id that does not exist is not an error", async () => {
    await expect(run(a.tenantId, randomUUID(), 0.2)).resolves.toBeUndefined();
  });
});
