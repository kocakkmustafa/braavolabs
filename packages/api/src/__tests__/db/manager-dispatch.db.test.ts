/** BRA-209: competing hierarchical deliveries against real PostgreSQL, without a queue worker or a model. */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runWithTenant } from "../../lib/tenant-context";
import { barrier, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const suite = hasTestDb ? describe : describe.skip;

suite("BRA-209: one manager dispatch per run attempt", () => {
  let db: PrismaClient;
  let seed: Seed;
  let other: Seed;
  let recordManagerDispatch: typeof import("../../modules/pipeline/hierarchical").recordManagerDispatch;
  const managerId = randomUUID();
  const messages = [{ role: "user", content: "go" }];

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "dispatch209");
    other = await seedTenant(db, "foreign209");
    await db.agent.create({
      data: { id: managerId, companyId: seed.companyId, name: "Manager", role: "manager", systemPrompt: "test", tools: [] },
    });
    await db.pipeline.update({
      where: { id: seed.pipelineId },
      data: { pipelineType: "HIERARCHICAL", managerAgentId: managerId },
    });
    ({ recordManagerDispatch } = await import("../../modules/pipeline/hierarchical"));
  });

  afterAll(async () => {
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });

  const dispatch = (runId: string, tenantId = seed.tenantId) =>
    runWithTenant(tenantId, () => recordManagerDispatch({
      runId, tenantId, managerId, workerIds: [], reasoning: "synthetic dispatch", jobId: randomUUID(),
    }));
  const race = (runId: string) => {
    const ready = barrier(2);
    const deliver = async () => {
      await ready();
      return dispatch(runId);
    };
    return Promise.all([deliver(), deliver()]);
  };
  const rows = (runId: string) => db.runStep.findMany({
    where: { runId, run: { tenantId: seed.tenantId } }, orderBy: { createdAt: "asc" },
  });
  const park = (runId: string) => db.runStep.create({
    data: {
      runId, agentId: managerId, stepIndex: 0, name: "manager:dispatch", status: "PENDING",
      input: { workerIds: [] }, reasoning: "interrupted", transcript: { messages },
      createdAt: new Date("2025-01-01T00:00:00Z"),
    },
  });

  it("only a newer delivery of this job can replace its own resume key, without losing the checkpoint", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const parked = await park(runId);
    const jobId = randomUUID();
    const deliver = (attempt: number) => runWithTenant(seed.tenantId, () => recordManagerDispatch({
      runId, tenantId: seed.tenantId, managerId, workerIds: [], reasoning: "redelivery", jobId, attempt,
    }));
    const original = await deliver(1);
    if (original.kind !== "resume") throw new Error("Expected a resumed manager");
    expect((await dispatch(runId)).kind).toBe("busy");
    const second = await deliver(2);
    expect(second).toMatchObject({ kind: "resume", id: parked.id, messages });
    expect((await deliver(2)).kind).toBe("busy");
    expect(await rows(runId)).toHaveLength(1);
    expect(await db.runStep.updateMany({
      where: { id: parked.id, runId, status: "RUNNING", startedAt: original.startedAt },
      data: { status: "COMPLETED" },
    })).toEqual({ count: 0 });
  });

  it("two fresh jobs produce one running row and one busy delivery", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const results = await race(runId);
    const stored = await rows(runId);
    expect(stored).toHaveLength(1);
    expect(results.map((r) => r.kind).sort()).toEqual(["busy", "start"]);
    expect(stored[0]).toMatchObject({ agentId: managerId, name: "manager:dispatch", stepIndex: 0, status: "RUNNING", startedAt: expect.any(Date) });
    expect(results).toContainEqual(expect.objectContaining({ kind: "start", id: stored[0].id, startedAt: stored[0].startedAt }));
  });

  it("two resume jobs claim the same parked checkpoint only once", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const parked = await park(runId);
    const results = await race(runId);
    const stored = await rows(runId);
    expect(stored).toHaveLength(1);
    expect(results.filter((r) => r.kind === "resume")).toHaveLength(1);
    expect(["busy", "lost"]).toContain(results.find((r) => r.kind !== "resume")?.kind);
    expect(stored[0]).toMatchObject({ id: parked.id, status: "RUNNING", startedAt: expect.any(Date) });
    expect(results).toContainEqual(expect.objectContaining({ kind: "resume", id: parked.id, startedAt: stored[0].startedAt, messages }));
  });

  it("another tenant cannot start a manager or claim a parked row", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const result = await dispatch(runId, other.tenantId);
    expect(await rows(runId)).toHaveLength(0);
    expect(result).toMatchObject({ kind: "lost" });
    const parked = await park(runId);
    expect(await dispatch(runId, other.tenantId)).toMatchObject({ kind: "lost" });
    expect(await rows(runId)).toEqual([parked]);
  });

  it.each(["PAUSED", "WAITING_APPROVAL", "FAILED", "COMPLETED", "PENDING"] as const)(
    "a %s run cannot start a dispatch",
    async (status) => {
      const runId = await seedRun(db, seed, status);
      const result = await dispatch(runId);
      expect(await rows(runId)).toHaveLength(0);
      expect(result).toMatchObject({ kind: "lost" });
    },
  );

  it.each(["COMPLETED", "FAILED"] as const)("a newer %s dispatch in the same generation suppresses stale pending work", async (status) => {
    const runId = await seedRun(db, seed, "RUNNING");
    // Use the real dispatch metadata and leave retryCount at zero, as during the gap before run finalization.
    await dispatch(runId);
    const [start] = await rows(runId);
    const terminal = await db.runStep.update({
      where: { id: start.id, runId }, data: { status, completedAt: new Date() },
    });
    const older = await park(runId);
    const result = await dispatch(runId);
    expect(await rows(runId)).toEqual([older, terminal]);
    expect(["busy", "lost"]).toContain(result.kind);
  });
});
