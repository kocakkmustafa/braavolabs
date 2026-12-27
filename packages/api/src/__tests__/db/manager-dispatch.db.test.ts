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
  let closeManagerDispatch: typeof import("../../modules/pipeline/manager-close").closeManagerDispatch;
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
    ({ closeManagerDispatch } = await import("../../modules/pipeline/manager-close"));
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

  it("only a confirmed inactive job can hand its checkpoint to a decision delivery", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const owner = await dispatch(runId);
    if (owner.kind !== "start") throw new Error("Expected a fresh manager");
    const [row] = await rows(runId);
    const jobId = (row.input as { jobId: string }).jobId;
    await db.runStep.update({
      where: { id: row.id, runId },
      data: { transcript: { messages, managerUsage: { costUsd: 1.75, promptTokens: 84, completionTokens: 6 } } },
    });
    const next = (inactive: string) => runWithTenant(seed.tenantId, () => recordManagerDispatch({
      runId, tenantId: seed.tenantId, managerId, workerIds: [], reasoning: "decision",
      jobId: "decision", inactive: { jobId: inactive, id: row.id, startedAt: owner.startedAt },
    }));
    expect((await next("another-job")).kind).toBe("busy");
    expect(await next(jobId)).toMatchObject({ kind: "resume", id: row.id, messages, promptTokens: 84, completionTokens: 6 });
    expect(Number((await db.run.findUniqueOrThrow({ where: { id: runId } })).costUsd)).toBeCloseTo(1.75, 6);
    expect((await next(jobId)).kind).toBe("busy");
    expect(await rows(runId)).toHaveLength(1);
  });

  it("re-parks the interrupted worker on manager redelivery without reopening a completed sibling", async () => {
    const runId = await seedRun(db, seed, "RUNNING");
    const jobId = randomUUID();
    const deliver = (attempt: number) => runWithTenant(seed.tenantId, () => recordManagerDispatch({
      runId, tenantId: seed.tenantId, managerId, workerIds: [], reasoning: "redelivery", jobId, attempt,
    }));
    await park(runId);
    const manager = await deliver(1);
    if (manager.kind !== "resume") throw new Error("Expected a resumed manager");
    const startedAt = new Date();
    const worker = await db.runStep.create({
      data: { runId, agentId: managerId, name: "delegate:worker", reasoning: "test", stepIndex: 1, status: "RUNNING", startedAt,
        input: { agentId: managerId, task: "go" }, transcript: { messages }, costUsd: 0.35, promptTokens: 36 },
    });
    const sibling = await db.runStep.create({
      data: { runId, agentId: managerId, name: "delegate:sibling", reasoning: "test", input: {}, stepIndex: 2, status: "COMPLETED" },
    });
    expect((await deliver(1)).kind).toBe("busy");
    expect((await rows(runId)).find((r) => r.id === worker.id)?.status).toBe("RUNNING");
    expect((await deliver(2)).kind).toBe("resume");
    const after = await rows(runId);
    expect(after.find((r) => r.id === sibling.id)?.status).toBe("COMPLETED");
    expect(after.find((r) => r.id === worker.id)).toMatchObject({
      status: "PENDING", transcript: { messages }, promptTokens: 36, costUsd: worker.costUsd,
    });
    expect(await db.runStep.updateMany({
      where: { id: worker.id, startedAt, status: "RUNNING" }, data: { status: "FAILED" },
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

  describe("closing the manager and its run", () => {
    type Claim = { id: string; startedAt: Date };
    type Outcome = Parameters<typeof closeManagerDispatch>[0]["outcome"];
    const start = async () => {
      const runId = await seedRun(db, seed, "RUNNING");
      const claim = await dispatch(runId);
      if (claim.kind !== "start") throw new Error("Expected a fresh manager dispatch");
      return { runId, claim };
    };
    const close = (runId: string, claim: Claim, outcome: Outcome, promptTokens = 31) =>
      runWithTenant(seed.tenantId, () => closeManagerDispatch({
        runId, tenantId: seed.tenantId, managerId, id: claim.id, startedAt: claim.startedAt,
        costUsd: 0.75, promptTokens, completionTokens: 4, outcome,
      }));
    const runOf = (runId: string) => db.run.findFirstOrThrow({
      where: { id: runId, tenantId: seed.tenantId },
      select: { status: true, output: true, error: true, completedAt: true, costUsd: true },
    });

    it.each([
      { kind: "answer", text: "stale answer" },
      { kind: "failure", error: "stale failure" },
      { kind: "park", checkpoint: { messages: [{ role: "user", content: "stale history" }] } },
    ] as const)("a replaced key cannot write $kind or raise the winner's cost", async (outcome) => {
      const runId = await seedRun(db, seed, "RUNNING");
      await db.run.update({ where: { id: runId }, data: { costUsd: 0.12 } });
      await park(runId);
      const jobId = randomUUID();
      const deliver = (attempt: number) => runWithTenant(seed.tenantId, () => recordManagerDispatch({
        runId, tenantId: seed.tenantId, managerId, workerIds: [], reasoning: "takeover", jobId, attempt,
      }));
      const stale = await deliver(1);
      const winner = await deliver(2);
      if (stale.kind !== "resume" || winner.kind !== "resume") throw new Error("Expected two successive manager claims");
      expect(winner.id).toBe(stale.id);
      expect(winner.startedAt.getTime()).toBeGreaterThan(stale.startedAt.getTime());
      const before = await rows(runId);
      const runBefore = await runOf(runId);
      expect(await close(runId, stale, outcome)).toBe(false);
      expect(await rows(runId)).toEqual(before);
      expect(await runOf(runId)).toEqual(runBefore);
      expect(await close(runId, winner, { kind: "answer", text: "winner" })).toBe(true);
      expect(await runOf(runId)).toMatchObject({ status: "COMPLETED", output: { text: "winner" } });
    });

    it("a pause before the final write preserves the answer for pickup on the same row", async () => {
      const { runId, claim } = await start();
      await db.run.update({ where: { id: runId }, data: { status: "PAUSED" } });
      expect(await close(runId, claim, { kind: "answer", text: "already answered" })).toBe(false);
      const paused = await runOf(runId);
      expect(paused).toMatchObject({ status: "PAUSED", completedAt: null, output: null });
      expect(Number(paused.costUsd)).toBeCloseTo(0.75, 6);
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      expect(await dispatch(runId)).toMatchObject({ kind: "final", answer: "already answered" });
      expect(await rows(runId)).toMatchObject([{ id: claim.id, promptTokens: 31, completionTokens: 4 }]);
    });

    it("parking replaces an earlier transcript, retains paid usage and leaves approval status intact", async () => {
      const { runId, claim } = await start();
      await db.runStep.update({ where: { id: claim.id }, data: { transcript: { messages } } });
      await db.run.update({ where: { id: runId }, data: { status: "WAITING_APPROVAL" } });
      const checkpoint = { messages: [
        ...messages,
        { role: "assistant", content: "", toolCalls: [{ id: "d1", name: "delegate", argumentsJson: "{}" }] },
        { role: "tool", toolCallId: "d1", content: JSON.stringify({ error: "Delegation interrupted: run is WAITING_APPROVAL" }) },
      ] };
      expect(await close(runId, claim, { kind: "park", checkpoint })).toBe(false);
      const waiting = await runOf(runId);
      expect(waiting).toMatchObject({ status: "WAITING_APPROVAL", completedAt: null });
      expect(Number(waiting.costUsd)).toBeCloseTo(0.75, 6);
      expect(await rows(runId)).toMatchObject([{
        id: claim.id, status: "PENDING", transcript: checkpoint, promptTokens: 31, completionTokens: 4,
      }]);
      await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
      expect(await dispatch(runId)).toMatchObject({ kind: "resume", id: claim.id, messages: checkpoint.messages });
    });

    it("an owned failure finalizes both rows with the measured cost and usage", async () => {
      const { runId, claim } = await start();
      expect(await close(runId, claim, { kind: "failure", error: "synthetic failure" })).toBe(true);
      const failed = await runOf(runId);
      expect(failed).toMatchObject({ status: "FAILED", error: "synthetic failure", completedAt: expect.any(Date) });
      expect(Number(failed.costUsd)).toBeCloseTo(0.75, 6);
      expect(await rows(runId)).toMatchObject([{
        id: claim.id, status: "FAILED", promptTokens: 31, completionTokens: 4, completedAt: expect.any(Date),
      }]);
    });

    it.each(["answer", "failure"] as const)("a cut delegation nobody took up again: what is left of it after a %s", async (kind) => {
      const { runId, claim } = await start();
      const elsewhere = await seedRun(db, seed, "RUNNING");
      const cut = { agentId: managerId, name: "delegate:worker", reasoning: "Interrupted", stepIndex: 1, status: "PENDING" as const,
        input: { agentId: managerId, task: "go" }, transcript: { messages }, costUsd: 0.2 };
      const [left, foreign] = [await db.runStep.create({ data: { ...cut, runId } }), await db.runStep.create({ data: { ...cut, runId: elsewhere } })];
      const done = await db.runStep.create({ data: { runId, agentId: managerId, name: "delegate:worker", reasoning: "again", stepIndex: 2, status: "COMPLETED", input: {} } });
      expect(await close(runId, claim, kind === "answer" ? { kind, text: "done" } : { kind, error: "synthetic failure" })).toBe(true);
      const after = await rows(runId);
      const row = after.find((r) => r.id === left.id)!;
      if (kind === "answer") {
        // Its status and cost stay, and a delegation given again is not touched.
        expect(row).toMatchObject({ status: "PENDING", reasoning: expect.stringContaining("nothing waits for it"), transcript: null, costUsd: left.costUsd });
      } else {
        expect(row).toEqual(left); // a retry goes on from it
      }
      expect(after.find((r) => r.id === done.id)).toEqual(done);
      expect(await rows(elsewhere)).toEqual([foreign]);
    });

    it("an invalid Int write leaves neither a terminal run nor a partially updated dispatch", async () => {
      const { runId, claim } = await start();
      const before = await rows(runId);
      const runBefore = await runOf(runId);
      // One above PostgreSQL int4. The run write itself uses only valid fields.
      await expect(close(runId, claim, { kind: "answer", text: "must not land" }, 2_147_483_648)).rejects.toThrow();
      expect(await runOf(runId)).toEqual(runBefore);
      expect(await rows(runId)).toEqual(before);
    });
  });
});
