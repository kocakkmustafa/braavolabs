/**
 * EKP-08 c end to end: real Postgres, real BullMQ worker, the real runner, executor, step gate and reviewer routes.
 * Only the model loop and push are replaced. Runs as the schema owner and, in CI's second pass, as aicos_app.
 */
import { randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { signedApproval } from "@braavo/core";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { acquireRealQueueLock, bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "../../../__tests__/db/db-harness";
import { enrollPhoneKey, type Enrolled } from "./enroll-phone-key";

bindEnvToTestDb();
const TEST_REDIS_URL = process.env.TEST_REDIS_URL;
if (TEST_REDIS_URL) process.env.REDIS_URL = TEST_REDIS_URL;

const loop = vi.hoisted(() => vi.fn());
const push = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../agent/claude", async (original) => ({
  ...await original<typeof import("../../agent/claude")>(), runAgentLoop: (...a: unknown[]) => loop(...a),
}));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined), notifyUser: push }));
vi.mock("../../run/handoff.trigger", () => ({ maybeOpenAutoHandoff: vi.fn() }));

const d = hasTestDb && TEST_REDIS_URL ? describe : describe.skip;
const HOOK_MS = 120_000;

d("ordered review in a real sequential run", () => {
  let db: PrismaClient, seed: Seed, base: string, closeServer: () => void, releaseLock: () => Promise<void>;
  let runner: typeof import("../runner");
  let queue: typeof import("../../../lib/queue");
  let runWithTenant: typeof import("../../../lib/tenant-context").runWithTenant;
  let passOrderedReview: typeof import("../ordered-review-gate").passOrderedReview;
  let requireStepApproval: typeof import("../step-approval").requireStepApproval;
  const owner = randomUUID(), first = randomUUID(), second = randomUUID();
  const keys = new Map<string, Enrolled>();
  let ran: string[], prompts: string[];

  const reviewed = (reviewers: string[]) => ({ tone: "plain", orderedApprovers: reviewers });
  const plan = (reviewers = [first, second]) => [
    { name: "draft", agentRole: "writer", order: 0 },
    { name: "publish", agentRole: "writer", order: 1, config: reviewed(reviewers) },
    { name: "report", agentRole: "writer", order: 2 },
  ];
  const setPlan = (reviewers?: string[]) => db.pipeline.updateMany({
    where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: plan(reviewers) } });
  const run = (id: string) => db.run.findFirstOrThrow({ where: { id, tenantId: seed.tenantId } });
  const review = (runId: string) => db.orderedStepReview.findFirst({ where: { tenantId: seed.tenantId, runId } });
  const setRole = (userId: string, role: "MEMBER" | "ADMIN") => db.user.updateMany({ where: { id: userId, tenantId: seed.tenantId }, data: { role } });
  const setRun = (id: string, data: object) => db.run.updateMany({ where: { id, tenantId: seed.tenantId }, data });

  beforeAll(async () => { releaseLock = await acquireRealQueueLock(TEST_REDIS_URL!); }, 300_000);
  afterAll(async () => { await releaseLock?.(); });
  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "ordgate");
    ({ runWithTenant } = await import("../../../lib/tenant-context"));
    for (const id of [owner, first, second]) {
      await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, emailVerifiedAt: new Date(), role: "ADMIN" } });
      await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id } });
      keys.set(id, await runWithTenant(seed.tenantId, () => enrollPhoneKey(db, seed.tenantId, id)));
    }
    await db.agent.create({ data: { id: randomUUID(), companyId: seed.companyId, name: "Writer", role: "writer", systemPrompt: "s", tools: [] } });
    runner = await import("../runner");
    queue = await import("../../../lib/queue");
    ({ passOrderedReview } = await import("../ordered-review-gate"));
    ({ requireStepApproval } = await import("../step-approval"));
    const { pipelineRouter } = await import("../router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/api/v1/pipelines", pipelineRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(r => server.once("listening", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1/pipelines/ordered-reviews`;
    closeServer = () => server.close();
    runner.initPipelineRunner();
  }, HOOK_MS);
  afterAll(async () => {
    closeServer?.();
    await queue?.closeWorkers().catch(() => undefined);
    await dropTenants(db, [seed.tenantId]);
    await db.$disconnect();
  }, HOOK_MS);
  beforeEach(async () => {
    process.env.JOB_STATE_DUAL_WRITE = "true";
    process.env.ORDERED_REVIEW_GATE = "true";
    ran = [];
    prompts = [];
    push.mockClear();
    // The routes allow 30 calls a minute per user; every case starts fresh.
    const { redis } = await import("../../../lib/redis");
    const counters = await redis.keys("rl:ordered-review*");
    if (counters.length > 0) await redis.del(...counters);
    await setPlan();
    loop.mockReset().mockImplementation(async (p: { userMessage: string; govContext: { runStepId: string } }) => {
      const row = await db.runStep.findFirstOrThrow({ where: { id: p.govContext.runStepId, run: { tenantId: seed.tenantId } } });
      ran.push(row.name);
      prompts.push(p.userMessage);
      return { finalContent: row.name + " done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
    });
  });
  afterEach(() => { delete process.env.JOB_STATE_DUAL_WRITE; delete process.env.ORDERED_REVIEW_GATE; });

  /** Runs one worker job of the run to its end. */
  async function work(runId: string) {
    const jobId = await runWithTenant(seed.tenantId, () => runner.enqueueRun(runId));
    await vi.waitFor(async () => expect(await (await queue.runQueue.getJob(jobId))?.getState()).toBe("completed"),
      { timeout: 30_000, interval: 100 });
  }
  async function start(starter: string | null = owner) {
    const created = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId,
      status: "PENDING", state: "READY", trigger: "manual", ownerUserId: starter } });
    if (starter) await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: starter, action: "run.start", resource: "run", resourceId: created.id } });
    await work(created.id);
    return created.id;
  }
  async function resume(runId: string) {
    await setRun(runId, { status: "RUNNING", state: "RUNNING" });
    await work(runId);
  }
  async function http(user: string, path: string, body?: object) {
    const res = await fetch(base + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId: user, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!)}` },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  }
  const read = (user: string, runId: string, k = keys.get(user)!) => http(user, `/${runId}?deviceId=${k.deviceId}&keyId=${k.keyId}`);
  async function sign(user: string, runId: string, decision: "APPROVED" | "REJECTED" = "APPROVED") {
    const { status, body: card } = await read(user, runId);
    expect(status).toBe(200);
    const payload = card.sign[decision];
    const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.get(user)!.privateKey,
      new TextEncoder().encode(signedApproval.signingInput(payload)!))).toString("base64url");
    const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload, signature };
    return { stepIndex: card.stepIndex, position: card.position, challenge: card.challenge, decision, envelope };
  }
  async function decide(user: string, runId: string, decision?: "APPROVED" | "REJECTED") {
    const body = await sign(user, runId, decision);
    return { body, res: await http(user, `/${runId}/decide`, body) };
  }
  /** Takes the issued review away again, so the next resume issues a new one. */
  async function unissue(runId: string) {
    await db.orderedStepReview.deleteMany({ where: { tenantId: seed.tenantId, runId } });
    await db.activityLog.deleteMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: "orderedReview.selected" } });
  }
  const ended = (runId: string, status: string) =>
    vi.waitFor(async () => expect((await run(runId)).status).toBe(status), { timeout: 30_000, interval: 100 });

  it("parks at the step, takes each named signature in order and then runs the step exactly once", async () => {
    const runId = await start();
    expect(ran).toEqual(["draft"]);
    const parked = await run(runId);
    expect(parked).toMatchObject({ status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", resumeCursor: 1 });
    expect(parked.deadline!.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
    expect(await review(runId)).toMatchObject({ stepIndex: 1, ownerId: owner, position: 0, closed: false, decisions: [] });
    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(first, "approval", expect.objectContaining({ data: { kind: "run", id: runId } }));

    expect((await fetch(`${base}/${runId}`)).status).toBe(401);
    // Only the reviewer whose turn it is can read the card, and only with their own key.
    for (const user of [owner, second]) expect((await read(user, runId)).status).toBe(404);
    expect((await read(first, runId, keys.get(second)!)).status).toBe(409);
    await setRole(first, "MEMBER");
    expect((await read(first, runId)).status).toBe(403);
    await setRole(first, "ADMIN");

    const one = await decide(first, runId);
    expect(one.res).toMatchObject({ status: 200, body: { closed: false, resumed: false } });
    expect(push).toHaveBeenLastCalledWith(second, "approval", expect.anything());
    expect((await http(first, `/${runId}/decide`, one.body)).status).toBe(409); // replay
    expect((await run(runId)).status).toBe("WAITING_APPROVAL");
    expect(ran).toEqual(["draft"]);

    expect((await decide(second, runId)).res).toMatchObject({ status: 200, body: { closed: true, resumed: true } });
    await ended(runId, "COMPLETED");
    expect(ran).toEqual(["draft", "publish", "report"]);
    expect(prompts[1]).toContain("plain");
    expect(prompts.join()).not.toContain(first);
    const row = (await review(runId))!;
    expect(row.decisions).toEqual([expect.objectContaining({ userId: first }), expect.objectContaining({ userId: second }),
      { consumedAt: expect.any(String) }]);
    expect((await run(runId)).deadline).toBeNull(); // the issued deadline is given back

    // Spent: the same review never lets the step run again.
    await db.runStep.deleteMany({ where: { runId, stepIndex: { gte: 1 }, run: { tenantId: seed.tenantId } } });
    await setRun(runId, { deadline: new Date(Date.now() + 3600_000) });
    await resume(runId);
    expect((await run(runId)).status).toBe("FAILED");
    expect(ran).toEqual(["draft", "publish", "report"]);
  }, 90_000);

  it("a rejection cancels the run and the step never runs", async () => {
    const runId = await start();
    expect((await decide(first, runId, "REJECTED")).res).toMatchObject({ status: 200, body: { closed: true, resumed: false } });
    expect(await run(runId)).toMatchObject({ status: "CANCELLED", completedAt: expect.any(Date) });
    await resume(runId); // even a forced restart finds a rejected review
    expect((await run(runId)).status).toBe("FAILED");
    expect(ran).toEqual(["draft"]);
  }, 90_000);

  it("a plain resume parks again on the same review; a lapsed or edited one refuses the step", async () => {
    const runId = await start();
    const before = await review(runId);
    await resume(runId);
    expect((await run(runId)).status).toBe("WAITING_APPROVAL");
    expect(await review(runId)).toEqual(before);
    expect(push).toHaveBeenCalledTimes(1);
    await setRun(runId, { deadline: new Date(Date.now() - 1000) });
    expect((await read(first, runId)).status).toBe(404);
    await resume(runId);
    expect((await run(runId)).status).toBe("FAILED");

    const edited = await start();
    await setPlan([second]);
    await resume(edited);
    expect((await run(edited)).status).toBe("FAILED");
    expect(ran).toEqual(["draft", "draft"]);
  }, 90_000);

  it("freezes the plan once a review exists: removing the reviewers or moving the step never runs it unsigned", async () => {
    const [draft, publish, report] = plan();
    const bare = { ...publish, config: { tone: "plain" } };
    const edit = (steps: object[]) => db.pipeline.updateMany({
      where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps } });
    for (const steps of [[draft, bare, report], [draft, { ...report, order: 1 }, { ...bare, order: 2 }]]) {
      await setPlan();
      const runId = await start();
      await edit(steps);
      await resume(runId);
      expect((await run(runId)).status).toBe("FAILED");
    }
    // The same after the review was spent.
    await setPlan();
    const spent = await start();
    await decide(first, spent);
    await decide(second, spent);
    await ended(spent, "COMPLETED");
    expect(ran).toEqual(["draft", "draft", "draft", "publish", "report"]);
    // A later step, first with only the job's own copy differing, then with the stored plan edited.
    const later = { tenantId: seed.tenantId, runId: spent, stepIndex: 2, stepName: "report", agentRole: "writer" };
    expect((await requireStepApproval(later)).proceed).toBe(true);
    await setRun(spent, { ownerUserId: null });
    expect((await requireStepApproval(later)).proceed).toBe(true); // an owner change is not a plan change
    await setRun(spent, { ownerUserId: owner });
    expect((await requireStepApproval({ ...later, config: { tone: "plain" } })).proceed).toBe(false);
    await edit([draft, bare, report]);
    await db.runStep.deleteMany({ where: { runId: spent, stepIndex: 2, run: { tenantId: seed.tenantId } } });
    await resume(spent);
    expect((await run(spent)).status).toBe("FAILED");
    await db.runStep.deleteMany({ where: { runId: spent, stepIndex: 1, run: { tenantId: seed.tenantId } } });
    await resume(spent);
    expect((await run(spent)).status).toBe("FAILED");
    expect(ran).toHaveLength(5);
  }, 90_000);

  it("a signature does not survive a rerun or edit of the step before it", async () => {
    const runId = await start();
    await decide(first, runId);
    const { body: card } = await read(second, runId);
    const signed = await sign(second, runId);
    const prior = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });
    const change = (data: object) => db.runStep.updateMany({ where: { id: prior.id, run: { tenantId: seed.tenantId } }, data });
    await change({ output: "other text" });
    expect((await read(second, runId)).status).toBe(404);
    expect((await http(second, `/${runId}/decide`, signed)).status).toBe(409); // signed before the edit
    await change({ output: prior.output });
    expect((await read(second, runId)).body).toEqual(card);
    await decide(second, runId);
    await ended(runId, "COMPLETED");

    const again = await start();
    await decide(first, again);
    const old = await db.runStep.findFirstOrThrow({ where: { runId: again, stepIndex: 0, run: { tenantId: seed.tenantId } } });
    await db.runStep.updateMany({ where: { id: old.id, run: { tenantId: seed.tenantId } }, data: { status: "RUNNING" } });
    await resume(again); // reruns the draft, then meets the old review
    expect(ran).toEqual(["draft", "publish", "report", "draft", "draft"]);
    expect((await read(second, again)).status).toBe(404);
    expect((await run(again)).status).toBe("FAILED");
  }, 90_000);

  it("sets queued messages aside before the signed step and ignores an earlier crashed attempt", async () => {
    await setPlan([first]);
    const runId = await start();
    await unissue(runId);
    const { agentId } = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });
    await db.runStep.create({ data: { runId, agentId, name: "draft", stepIndex: 0, status: "RUNNING", reasoning: "crashed" } });
    await resume(runId);
    expect((await run(runId)).status).toBe("WAITING_APPROVAL");
    const message = await db.steeringMessage.create({ data: { runId, kind: "STEER", content: "publish something else" } });
    expect((await decide(first, runId)).res.body).toMatchObject({ resumed: true, resumeNeeded: false });
    await ended(runId, "COMPLETED");
    expect((await db.steeringMessage.findFirstOrThrow({ where: { id: message.id, run: { tenantId: seed.tenantId } } })).consumedAt).not.toBeNull();
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action: "orderedReview.steeringSetAside" } })).toBe(1);
  }, 90_000);

  it("spends an approved review once, only for the reviewed step and current members", async () => {
    await setPlan([first]);
    const runId = await start();
    // Another undecided approval keeps the run waiting after the review closes.
    const other = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "SPEND", description: "x", status: "PENDING" } });
    expect((await decide(first, runId)).res.body).toMatchObject({ closed: true, resumed: false });
    expect((await run(runId)).status).toBe("WAITING_APPROVAL");
    await db.approval.deleteMany({ where: { id: other.id, tenantId: seed.tenantId } });

    const input = { tenantId: seed.tenantId, runId, stepIndex: 1, stepName: "publish", agentRole: "writer", config: reviewed([first]) };
    const passes = async (change: object = {}) => (await passOrderedReview({ ...input, ...change })).proceed;
    expect(await passes()).toBe(false); // not running yet
    await setRun(runId, { status: "RUNNING", state: "RUNNING" });
    // The step before it changed after the last signature.
    const prior = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });
    const output = (value: unknown) => db.runStep.updateMany({ where: { id: prior.id, run: { tenantId: seed.tenantId } }, data: { output: value as string } });
    await output("other text");
    expect(await passes()).toBe(false);
    await output(prior.output);
    // The executing copy differs from the reviewed plan.
    expect(await passes({ config: { ...input.config, tone: "loud" } })).toBe(false);
    expect(await passes({ agentRole: "other" })).toBe(false);
    // A reviewer who lost the role no longer counts.
    await setRole(first, "MEMBER");
    expect(await passes()).toBe(false);
    await setRole(first, "ADMIN");
    expect((await Promise.all([passes(), passes()])).filter(Boolean)).toHaveLength(1);
  }, 90_000);

  it("keeps a run deadline that was already set", async () => {
    const runId = await start();
    const deadline = new Date(Date.now() + 3600_000);
    await unissue(runId);
    await setRun(runId, { deadline });
    await resume(runId);
    expect((await run(runId)).deadline).toEqual(deadline);
    await decide(first, runId);
    await decide(second, runId);
    await ended(runId, "COMPLETED");
    expect((await run(runId)).deadline).toEqual(deadline);
  }, 90_000);

  it("refuses without an owner, without lifecycle state and with the flag OFF", async () => {
    expect((await run(await start(null))).status).toBe("FAILED");
    delete process.env.JOB_STATE_DUAL_WRITE;
    expect((await run(await start())).status).toBe("FAILED");
    process.env.JOB_STATE_DUAL_WRITE = "true";
    delete process.env.ORDERED_REVIEW_GATE;
    const off = await start();
    expect(await run(off)).toMatchObject({ status: "FAILED", resumeCursor: null, deadline: null });
    expect(await db.orderedStepReview.count({ where: { tenantId: seed.tenantId, runId: off } })).toBe(0);
    expect((await read(first, off)).status).toBe(404);
    expect((await http(first, `/${off}/decide`, {})).status).toBe(404);
    expect(ran).toEqual(["draft", "draft", "draft"]);
  }, 90_000);
});
