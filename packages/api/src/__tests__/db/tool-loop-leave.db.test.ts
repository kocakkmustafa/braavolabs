// GOZ-03: a run paused by the repeated tool guard can always be left again by a person: after the switch went off, by Retry,
// after a hard stop, and when an earlier worker died in the middle of a tool. The queue is a stand-in; the routes and the database are real.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";
import { runWithTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const enqueue = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../modules/pipeline/runner", async (original) => ({ ...await original<object>(), enqueueRun: enqueue }));
vi.mock("../../services/push", () => ({ notifyUser: vi.fn(async () => undefined), notifyTenantUsers: vi.fn(async () => undefined) }));

describe.skipIf(!hasTestDb)("GOZ-03 leaving a run paused by the repeated tool guard", () => {
  const db = makeClient(), userId = randomUUID();
  let seed: Seed, server: Server, base: string, agentId: string;

  beforeAll(async () => {
    seed = await seedTenant(db, "loop-leave");
    const { tenantId, companyId } = seed;
    await db.user.create({ data: { id: userId, tenantId, email: `${userId}@example.invalid`, role: "ADMIN" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId, role: "OWNER" } });
    agentId = (await db.agent.create({ data: { companyId, name: "a", role: "a", systemPrompt: "" } })).id;
    const { authMiddleware } = await import("../../middleware/auth");
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    server = express().use(express.json()).use("/runs", authMiddleware, runRouter).use(errorHandler).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }, 120_000);
  afterAll(async () => {
    server?.close();
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  });
  beforeEach(() => { vi.stubEnv("RUN_TOOL_LOOP", "true"); vi.stubEnv("JOB_STATE_DUAL_WRITE", "true"); enqueue.mockClear(); });
  afterEach(() => vi.unstubAllEnvs());

  const post = async (runId: string, what: "resume" | "retry") => {
    const r = await fetch(`${base}/runs/${runId}/${what}`, { method: "POST", body: "{}", headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: r.status, body: await r.json() as Record<string, unknown> };
  };
  const step = async (runId: string, index = 0) => {
    const claimStartedAt = new Date();
    const row = await db.runStep.create({ data: { runId, agentId, name: `step ${index}`, stepIndex: index, reasoning: "test", status: "RUNNING", startedAt: claimStartedAt } });
    return () => ({ tenantId: seed.tenantId, companyId: seed.companyId, runId, agentId, runStepId: row.id, claimStartedAt, tool: "search", eventId: randomUUID() });
  };
  /** Five calls of one tool in a row: the guard pauses the run and its step waits. */
  const paused = async (before?: (runId: string) => Promise<void>) => {
    const { beginTool, finishTool } = await import("../../lib/run-loop-store");
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    await before?.(runId);
    const event = await step(runId, 1);
    await runWithTenant(seed.tenantId, async () => {
      for (let i = 1; i <= 5; i++) {
        const e = event();
        expect(await beginTool(e)).toBe(true);
        expect(await finishTool(e, "success")).toBe(i === 5 ? "pause" : "continue");
      }
    });
    await db.runStep.updateMany({ where: { runId, status: "RUNNING" }, data: { status: "PENDING" } });
    return runId;
  };
  /** A worker takes the run up again, with the guard on: its first tool may start. */
  const works = async (runId: string) => {
    vi.stubEnv("RUN_TOOL_LOOP", "true");
    const { beginTool, checkDispatch } = await import("../../lib/run-loop-store");
    const e = (await step(runId, 1))();
    return runWithTenant(seed.tenantId, async () => await checkDispatch(e) && await beginTool(e));
  };

  it("the switch is off again: a person resumes the run, and nothing of the old pause is left when it is on once more", async () => {
    const runId = await paused();
    vi.stubEnv("RUN_TOOL_LOOP", "false");
    expect(await post(runId, "resume")).toMatchObject({ status: 200 });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(await works(runId)).toBe(true);
  });

  it.each(["true", "false"])("Retry of the paused run lets its tools work again (switch %s)", async (on) => {
    const runId = await paused();
    vi.stubEnv("RUN_TOOL_LOOP", on);
    expect(await post(runId, "retry")).toMatchObject({ status: 200 });
    expect(await works(runId)).toBe(true);
  });

  it("Retry after a hard stop of the paused run lets its tools work again", async () => {
    const runId = await paused();
    await db.run.update({ where: { id: runId }, data: { status: "FAILED", state: "FAILED", completedAt: new Date() } });
    expect(await post(runId, "retry")).toMatchObject({ status: 200 });
    expect(await works(runId)).toBe(true);
  });

  it("a tool that a dead worker never finished does not hold the run for good", async () => {
    const { beginTool } = await import("../../lib/run-loop-store");
    const runId = await paused(async (id) => {
      const e = (await step(id))();
      await runWithTenant(seed.tenantId, () => beginTool(e));
      await db.runStep.update({ where: { id: e.runStepId }, data: { status: "FAILED" } }); // the attempt was given up and began again
    });
    expect(await post(runId, "resume")).toMatchObject({ status: 200 });
    expect(await works(runId)).toBe(true);
  });

  it.each([["delegate", true], ["search", false]] as const)("a manager row taken over from a dead worker in the middle of %s goes on: %s", async (tool, on) => {
    const { beginTool, checkDispatch } = await import("../../lib/run-loop-store");
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    const e = { ...(await step(runId))(), tool };
    await runWithTenant(seed.tenantId, () => beginTool(e));
    const within = () => runWithTenant(seed.tenantId, () => checkDispatch({ ...e, eventId: randomUUID() }));
    await expect(within()).rejects.toThrow("Unresolved"); // the same attempt still has it open
    // The next worker keeps the row and takes the cut delegations up again (pipeline/hierarchical.ts).
    const claimStartedAt = new Date(e.claimStartedAt.getTime() + 1000);
    await db.runStep.update({ where: { id: e.runStepId }, data: { startedAt: claimStartedAt } });
    const next = { ...e, claimStartedAt, eventId: randomUUID() };
    const taken = runWithTenant(seed.tenantId, async () => await checkDispatch(next) && await beginTool(next));
    if (on) expect(await taken).toBe(true);
    else await expect(taken).rejects.toThrow("Unresolved"); // nobody knows what became of it: the run ends and says so
  });

  it("a step beside it that is still at work holds the resume", async () => {
    const runId = await paused();
    await step(runId, 2);
    expect(await post(runId, "resume")).toMatchObject({ status: 409, body: { code: "RUN_NOT_READY" } });
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a step beside it that is still at work holds Retry too, and nothing of the pause or the attempts is used up", async () => {
    const runId = await paused();
    await step(runId, 2);
    expect(await post(runId, "retry")).toMatchObject({ status: 409, body: { code: "RUN_NOT_READY" } });
    expect(enqueue).not.toHaveBeenCalled();
    expect(await db.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({ status: "PAUSED", retryCount: 0 });
    expect(await db.runToolCompletion.count({ where: { runId, reason: "repeated_tool", resumed: false } })).toBe(1);
  });

  it.each([["resume", "PAUSED"], ["retry", "PAUSED"], ["retry", "FAILED"]] as const)("the queue refuses after %s of a %s run: the pause holds again", async (what, from) => {
    const runId = await paused();
    if (from === "FAILED") await db.run.update({ where: { id: runId }, data: { status: "FAILED", state: "FAILED", completedAt: new Date() } });
    enqueue.mockRejectedValueOnce(new Error("queue down"));
    expect((await post(runId, what)).status).toBeGreaterThanOrEqual(500);
    expect(await db.run.findUniqueOrThrow({ where: { id: runId } })).toMatchObject({ status: from, retryCount: 0 });
    expect(await db.runToolCompletion.count({ where: { runId, reason: "repeated_tool", resumed: false } })).toBe(1);
    expect(await post(runId, what)).toMatchObject({ status: 200 });
    expect(await works(runId)).toBe(true);
  });

  it("Retry of a run that a person stopped hard says so, not that it is being retried", async () => {
    const runId = await seedRun(db, seed, "FAILED", "FAILED");
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "governance.hard_stop", resource: "run", resourceId: runId } });
    expect(await post(runId, "retry")).toMatchObject({ status: 409, body: { code: "run_not_retryable" } });
    expect(enqueue).not.toHaveBeenCalled();
  });
});
