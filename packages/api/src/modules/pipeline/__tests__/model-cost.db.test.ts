import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

// GOZ-04: the second record of a run's cost per model. Real PostgreSQL, as the
// schema owner and as aicos_app (row-level security) when that role is set.
describe.skipIf(!hasTestDb)("run_model_costs", () => {
  let db: ReturnType<typeof makeClient>;
  let seed: Seed;
  let other: Seed;
  let agentId: string;
  let lib: typeof import("../model-cost");
  let inTenant: <T>(tenantId: string, fn: () => Promise<T>) => Promise<T>;

  beforeAll(async () => {
    db = makeClient();
    lib = await import("../model-cost");
    const { runWithTenant } = await import("../../../lib/tenant-context");
    inTenant = (tenantId, fn) => runWithTenant(tenantId, fn);
    seed = await seedTenant(db, "modelcost");
    other = await seedTenant(db, "modelcost-other");
    ({ id: agentId } = await db.agent.create({ data: { companyId: seed.companyId, name: "a", role: "r", systemPrompt: "" } }));
  });
  beforeEach(() => vi.stubEnv("RUN_RECEIPT_USAGE", "true"));
  afterEach(() => vi.unstubAllEnvs());
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });

  async function unit(o: { name?: string; stepIndex?: number } = {}) {
    const runId = await seedRun(db, seed, "RUNNING");
    const startedAt = new Date();
    const step = await db.runStep.create({ data: { runId, agentId, name: o.name ?? "work", stepIndex: o.stepIndex ?? 1, reasoning: "test", status: "RUNNING", startedAt } });
    const recorder = (over: Partial<Parameters<typeof lib.createModelCosts>[0]> = {}) =>
      lib.createModelCosts({ tenantId: seed.tenantId, runId, stepId: step.id, claim: { id: step.id, startedAt }, priorUsd: 0, ...over });
    const leg = (paid: [number, string?][], over: Partial<Parameters<typeof lib.createModelCosts>[0]> = {}) =>
      inTenant(over.tenantId ?? seed.tenantId, async () => {
        const costs = recorder(over);
        for (const [usd, model] of paid) costs.add(usd, model);
        await costs.finish();
      });
    const rows = async () => (await db.runModelCost.findMany({ where: { runId }, orderBy: [{ stepId: "asc" }, { model: "asc" }] }))
      .map((r) => [r.tenantId === seed.tenantId, r.stepId, r.model, r.costUsd.toFixed(6)]);
    return { runId, stepId: step.id, startedAt, recorder, leg, rows };
  }

  it("keeps one row per model of a step, adds turns up, and records nothing without a model or an amount", async () => {
    const u = await unit();
    await u.leg([[0.00004, "m1"], [0.000007, "m2"], [0.00001, "m1"], [0.5], [0, "m3"], [-1, "m3"], [Number.NaN, "m3"], [0.1, ""]]);
    expect(await u.rows()).toEqual([[true, u.stepId, "m1", "0.000050"], [true, u.stepId, "m2", "0.000007"]]);
  });

  it("continues a later leg on what the earlier one recorded, and a repeated write changes nothing", async () => {
    const u = await unit();
    await u.leg([[0.00004, "m1"]]);
    await u.leg([[0.00001, "m1"], [0.000003, "m2"]], { priorUsd: 0.00004 });
    const both = [[true, u.stepId, "m1", "0.000050"], [true, u.stepId, "m2", "0.000003"]];
    expect(await u.rows()).toEqual(both);
    // A figure below the stored one never lowers it.
    await db.runModelCost.updateMany({ where: { tenantId: seed.tenantId, runId: u.runId, model: "m1" }, data: { costUsd: "0.9" } });
    await u.leg([], { priorUsd: 0.00005 });
    expect((await u.rows())[0]).toEqual([true, u.stepId, "m1", "0.900000"]);
  });

  it("does not add its own amount again when a write was committed but its answer was lost", async () => {
    const { prisma } = await import("../../../lib/db");
    const raw = (globalThis as unknown as { basePrisma?: typeof prisma }).basePrisma ?? prisma;
    const holder = raw as unknown as { $transaction: (...a: unknown[]) => Promise<unknown> };
    const original = holder.$transaction;
    let lost = 0;
    const u = await unit();
    await u.leg([[0.00003, "m1"]]);
    holder.$transaction = async (...a) => {
      const answer = await original.apply(raw, a);
      if (lost++ === 0) throw new Error("connection closed after the commit");
      return answer;
    };
    try { await u.leg([[0.0001, "m1"]], { priorUsd: 0.00003 }); } finally { holder.$transaction = original; }
    expect(lost).toBe(2);
    expect(await u.rows()).toEqual([[true, u.stepId, "m1", "0.000130"]]);
  });

  it("records nothing for a unit whose earlier cost has no model rows: a part must not look like the whole", async () => {
    const u = await unit();
    await u.leg([[0.00001, "m1"]], { priorUsd: 0.3 });
    expect(await u.rows()).toEqual([]);
  });

  it("writes only under this worker's running claim, in its own run and tenant", async () => {
    const u = await unit();
    await u.leg([[0.1, "m1"]], { claim: { id: u.stepId, startedAt: new Date(u.startedAt.getTime() - 1000) } });
    await u.leg([[0.1, "m1"]], { claim: { id: u.stepId, startedAt: null } });
    await u.leg([[0.1, "m1"]], { tenantId: other.tenantId });
    const foreign = await unit();
    await u.leg([[0.1, "m1"]], { runId: foreign.runId });
    await db.runStep.update({ where: { id: u.stepId }, data: { status: "FAILED" } });
    await u.leg([[0.1, "m1"]]);
    expect(await u.rows()).toEqual([]);
    expect(await foreign.rows()).toEqual([]);
  });

  it("keeps the manager in one row per model, beside the steps", async () => {
    const u = await unit({ name: "manager:dispatch", stepIndex: 0 });
    await u.leg([[0.00001, "m1"]], { stepId: null });
    await u.leg([[0.00002, "m1"]], { stepId: null, priorUsd: 0.00001 });
    await u.leg([[0.00005, "m1"]]);
    expect((await u.rows()).sort()).toEqual([[true, u.stepId, "m1", "0.000050"], [true, null, "m1", "0.000030"]].sort());
  });

  // The lock order of claimEffect, the loop store and the manager's takeover: the run, then the step.
  it("does not deadlock with a writer that locks the run and then the step", async () => {
    const u = await unit();
    let writing!: Promise<void>;
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM runs WHERE id = ${u.runId} FOR UPDATE`;
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      writing = u.leg([[0.00004, "m1"]]);
      await vi.waitFor(async () => {
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
        expect(n).toBeGreaterThan(0);
      }, { timeout: 5000, interval: 20 });
      // Free: the recorder waits for the run without holding the step.
      await tx.$queryRaw`SELECT id FROM run_steps WHERE id = ${u.stepId} FOR UPDATE NOWAIT`;
    }, { timeout: 10_000 });
    await writing;
    expect(await u.rows()).toEqual([[true, u.stepId, "m1", "0.000040"]]);
  });

  it("gives up a blocked write inside the step's exit wait and holds no lock afterwards", async () => {
    const u = await unit();
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM runs WHERE id = ${u.runId} FOR UPDATE`;
      const before = Date.now();
      await u.leg([[0.00004, "m1"]]);
      expect(Date.now() - before).toBeLessThan(3500);
      await tx.$queryRaw`SELECT id FROM run_steps WHERE id = ${u.stepId} FOR UPDATE NOWAIT`;
    }, { timeout: 10_000 });
    expect(await u.rows()).toEqual([]);
  });

  it("writes nothing with the switch off", async () => {
    vi.stubEnv("RUN_RECEIPT_USAGE", "false");
    const u = await unit();
    await u.leg([[0.1, "m1"]]);
    await inTenant(seed.tenantId, async () => {
      const { tenantTx } = await import("../../../lib/db");
      await tenantTx((tx) => lib.addSweptModelCost(tx, { tenantId: seed.tenantId, runId: u.runId, stepId: u.stepId, model: "m1", micros: 5n, priorStepUsd: 0 }));
    });
    expect(await u.rows()).toEqual([]);
  });

  it("adds a worst-case settlement to the unit's row, unless that unit is not known per model", async () => {
    const { tenantTx } = await import("../../../lib/db");
    const sweep = (u: Awaited<ReturnType<typeof unit>>, micros: bigint, priorStepUsd: number, tenantId = seed.tenantId) =>
      inTenant(tenantId, () => tenantTx((tx) => lib.addSweptModelCost(tx, { tenantId, runId: u.runId, stepId: u.stepId, model: "m1", micros, priorStepUsd })));
    const fresh = await unit();
    await sweep(fresh, 5n, 0);
    await sweep(fresh, 7n, 0.000005);
    expect(await fresh.rows()).toEqual([[true, fresh.stepId, "m1", "0.000012"]]);
    const old = await unit();
    await sweep(old, 5n, 0.3);
    await sweep(old, 5n, 0, other.tenantId);
    expect(await old.rows()).toEqual([]);
  });

  it("is read by its own tenant only and goes with its run", async () => {
    const u = await unit();
    await u.leg([[0.00004, "m1"]]);
    const { tenantTx } = await import("../../../lib/db");
    const read = (tenantId: string) => inTenant(tenantId, () => tenantTx((tx) => tx.runModelCost.count({ where: { tenantId, runId: u.runId } })));
    expect(await read(seed.tenantId)).toBe(1);
    expect(await read(other.tenantId)).toBe(0);
    await db.run.delete({ where: { id: u.runId } });
    expect(await db.runModelCost.count({ where: { runId: u.runId } })).toBe(0);
  });

  it("shows, through the receipts reader, a lost write that equal totals hide", async () => {
    const { readReceiptUsage } = await import("../../run/receipt-usage");
    const u = await unit();
    const callId = randomUUID();
    await db.spendHold.create({ data: { tenantId: seed.tenantId, callId, binding: randomUUID(), companyId: seed.companyId, projectId: seed.pipelineId,
      runId: u.runId, stepId: u.stepId, agentId, model: "m1", claimAt: u.startedAt, maximum: 100n, payer: "tenant", keySource: "tenant", state: "open" } });
    await db.spendHold.updateMany({ where: { tenantId: seed.tenantId, callId, state: "open" }, data: { state: "settled", actual: 40n, closedAt: new Date() } });
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", resource: "run", resourceId: u.runId, action: "model.spend",
      details: { callId, runStepId: u.stepId, actualMicros: "40" } } });
    await u.leg([[0.00004, "m2"]]); // m2 has no hold; m1's cost was lost
    await db.runStep.update({ where: { id: u.stepId }, data: { status: "COMPLETED", costUsd: "0.00004" } });
    await db.run.update({ where: { id: u.runId }, data: { status: "COMPLETED", costUsd: "0.00004" } });
    expect(await readReceiptUsage(seed.tenantId, u.runId)).toMatchObject({
      match: { status: "matched" },
      coverage: { outsideMicroUsd: "40", covered: false },
      causes: { status: "unexplained", unexplainedMicroUsd: "40", modelStatus: "differs" },
    });
    // Right record: the same totals are now covered.
    await db.runModelCost.deleteMany({ where: { tenantId: seed.tenantId, runId: u.runId } });
    await db.runModelCost.create({ data: { tenantId: seed.tenantId, runId: u.runId, stepId: u.stepId, model: "m1", costUsd: "0.00004" } });
    expect(await readReceiptUsage(seed.tenantId, u.runId)).toMatchObject({
      coverage: { outsideMicroUsd: "0", covered: true }, causes: { status: "none", modelStatus: "matched" },
    });
  });
});
