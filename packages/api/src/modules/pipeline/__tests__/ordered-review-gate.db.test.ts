/**
 * EKP-08 c end to end: real Postgres, real BullMQ worker, the real runner, executor, step gate and reviewer routes.
 * Only the model loop and push are replaced. Runs as the schema owner and, in CI's second pass, as aicos_app.
 */
import { createHash, randomUUID } from "node:crypto";
import type { AddressInfo } from "node:net";
import { signedApproval } from "@braavo/core";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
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
  let during: Record<string, () => Promise<void>>; // what happens while the agent works on a step
  let origin: string;
  let wait: { maxMs: number }; // how long a job waits for the worker that has the step
  let runApprovalExpiry: () => Promise<void>;
  const writer = () => db.agent.findFirstOrThrow({ where: { companyId: seed.companyId, role: "writer", company: { tenantId: seed.tenantId } } });
  const setWriter = (data: object) => db.agent.updateMany({ where: { companyId: seed.companyId, role: "writer", company: { tenantId: seed.tenantId } }, data });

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
    wait = (await import("../approval-resume")).PARK_WAIT;
    const { pipelineRouter } = await import("../router");
    const { errorHandler } = await import("../../../middleware/error");
    const app = express();
    app.use(express.json());
    app.use("/api/v1/pipelines", pipelineRouter);
    app.use("/api/v1/runs", (await import("../../run/router")).runRouter);
    app.use("/api/v1/approvals", (await import("../../approval/router")).approvalRouter);
    const cron = await import("../../approval/expiry-cron");
    runApprovalExpiry = () => cron.runApprovalExpiry([seed.tenantId]);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await new Promise(r => server.once("listening", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/v1`;
    base = origin + "/pipelines/ordered-reviews";
    closeServer = () => server.close();
    process.env.RUN_WORKER_CONCURRENCY = "2"; // two jobs of one run can meet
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
    wait.maxMs = 300;
    ran = [];
    prompts = [];
    during = {};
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
      await during[row.name]?.();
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
  const http = (user: string, path: string, body?: object) => api(user, "/pipelines/ordered-reviews" + path, body);
  async function api(user: string, path: string, body?: object) {
    const res = await fetch(origin + path, { method: body ? "POST" : "GET", headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId: user, tenantId: seed.tenantId, role: "ADMIN" }, process.env.JWT_SECRET!)}` },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  }
  const read = (user: string, runId: string, k = keys.get(user)!) => http(user, `/${runId}?deviceId=${k.deviceId}&keyId=${k.keyId}`);
  async function sign(user: string, runId: string, decision: "APPROVED" | "REJECTED" = "APPROVED") {
    const { status, body: card } = await read(user, runId);
    expect(status).toBe(200);
    const payload = card.sign[decision];
    // What every card to sign brings, unless its review is from before version 4: the text the signed hash is made of.
    if (card.signedText) expect("v1:" + textHash(card.signedText.text)).toBe(payload.actionHash);
    const signature = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, keys.get(user)!.privateKey,
      new TextEncoder().encode(signedApproval.signingInput(payload)!))).toString("base64url");
    const envelope = { protocol: "braavo.signed-approval", version: 1, algorithm: "ES256", payload, signature };
    return { stepIndex: card.stepIndex, position: card.position, challenge: card.challenge, decision, envelope };
  }
  async function decide(user: string, runId: string, decision?: "APPROVED" | "REJECTED") {
    const body = await sign(user, runId, decision);
    return { body, res: await http(user, `/${runId}/decide`, body) };
  }
  const textHash = (text: string) => createHash("sha256").update("ordered-review.v4\n" + text).digest("hex");
  /** What the executor holds when it reaches the second step of the plan. */
  async function held(runId: string) {
    const prior = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0, status: "COMPLETED", run: { tenantId: seed.tenantId } } });
    const company = await db.company.findFirstOrThrow({ where: { id: seed.companyId, tenantId: seed.tenantId } });
    return { agent: await writer(), companyConfig: company.config,
      received: { input: prior.output as unknown, memory: {}, companyName: company.name, memberInput: false } };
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

    // Spent: the same signatures never let the step run again. It waits for new ones.
    await db.runStep.deleteMany({ where: { runId, stepIndex: 2, run: { tenantId: seed.tenantId } } });
    await db.runStep.updateMany({ where: { runId, stepIndex: 1, run: { tenantId: seed.tenantId } }, data: { status: "FAILED" } });
    await setRun(runId, { deadline: new Date(Date.now() + 3600_000) });
    await resume(runId);
    expect((await run(runId)).status).toBe("WAITING_APPROVAL");
    expect(ran).toEqual(["draft", "publish", "report"]);
  }, 90_000);

  it("a review issued before version 4 keeps its hash until it is spent; the next one of the step brings its text", async () => {
    const { loadReviewContent, reviewHashV3 } = await import("../ordered-review");
    const { currentReviewScope } = await import("../ordered-review-gate");
    const { tenantTx } = await import("../../../lib/db");
    const runId = await start();
    const issued = (await review(runId))!;
    expect((await read(first, runId)).body.signedText).toEqual({ version: 4, text: expect.any(String) });
    // As the release before wrote it.
    const old = await runWithTenant(seed.tenantId, () => tenantTx(async tx => {
      const { scope } = await currentReviewScope(tx, seed.tenantId, runId, 1);
      return reviewHashV3((await loadReviewContent(tx, seed.tenantId, scope)).content);
    }));
    expect(old).not.toBe(issued.actionHash);
    await db.orderedStepReview.updateMany({ where: { tenantId: seed.tenantId, runId }, data: { actionHash: old } });

    const { body: card } = await read(first, runId);
    expect(card).toMatchObject({ signedText: null, sign: { APPROVED: { actionHash: "v1:" + old } } });
    expect((await http(first, `/${runId}/view`)).body).toMatchObject({ outdated: false, myTurn: true });
    // It is held to what it covers as before.
    const signed = await sign(first, runId);
    await setWriter({ systemPrompt: "other" });
    expect((await read(first, runId)).status).toBe(404);
    expect((await http(first, `/${runId}/decide`, signed)).status).toBe(409);
    await setWriter({ systemPrompt: "s" });
    expect((await decide(first, runId)).res.status).toBe(200);
    let cut = true;
    during.publish = async () => { if (cut) { cut = false; throw new Error("cut"); } };
    expect((await decide(second, runId)).res).toMatchObject({ status: 200, body: { closed: true, resumed: true } });
    await ended(runId, "FAILED");
    expect(ran).toEqual(["draft", "publish"]);
    expect(await review(runId)).toMatchObject({ actionHash: old, decisions: [{}, {}, { consumedAt: expect.any(String) }] });

    await setRun(runId, { deadline: new Date(Date.now() + 3600_000), completedAt: null });
    await resume(runId);
    const { body: next } = await read(first, runId);
    expect(next).toMatchObject({ attempt: 2, signedText: { version: 4 } });
    expect("v1:" + textHash(next.signedText.text)).toBe(next.sign.APPROVED.actionHash);
    for (const user of [first, second]) expect((await decide(user, runId)).res.status).toBe(200);
    await ended(runId, "COMPLETED");
    expect(ran).toEqual(["draft", "publish", "publish", "report"]);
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

    const input = { tenantId: seed.tenantId, runId, stepIndex: 1, stepName: "publish", agentRole: "writer", config: reviewed([first]), ...await held(runId) };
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
    // So does the executing copy of the agent, or its stored definition.
    expect(await passes({ agent: { ...input.agent, systemPrompt: "older" } })).toBe(false);
    expect(await passes({ agent: undefined })).toBe(false);
    // Or what it would work with, or the company settings that pick its model.
    expect(await passes({ received: undefined })).toBe(false);
    for (const change of [{ input: "other" }, { memory: { a: 1 } }, { companyName: "other" }, { memberInput: true }]) {
      expect(await passes({ received: { ...input.received, ...change } })).toBe(false);
    }
    expect(await passes({ companyConfig: { modelMode: "CASCADE" } })).toBe(false);
    for (const change of [{ systemPrompt: "other" }, { tools: ["send_email"] }, { autonomy: "AUTONOMOUS" }, { model: "other" }]) {
      await setWriter(change);
      expect(await passes()).toBe(false);
      expect(await passes({ agent: await writer() })).toBe(false);
      await setWriter({ systemPrompt: "s", tools: [], autonomy: input.agent.autonomy, model: input.agent.model });
    }
    // A reviewer who lost the role no longer counts.
    await setRole(first, "MEMBER");
    expect(await passes()).toBe(false);
    await setRole(first, "ADMIN");
    // Two jobs of the run at once: one has the step, the other leaves it alone and fails nothing.
    const both = await Promise.all([passOrderedReview(input), passOrderedReview(input)]);
    expect(both.filter(r => r.proceed)).toHaveLength(1);
    expect(both.find(r => !r.proceed)).toMatchObject({ reason: "step_running" });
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

  it("shows the agent's definition and voids the signatures when its prompt or tool list changes", async () => {
    const runId = await start();
    await decide(first, runId);
    const { body: card } = await read(second, runId);
    expect(card.agent).toMatchObject({ role: "writer", systemPrompt: "s", tools: [] });
    const signed = await sign(second, runId);
    for (const change of [{ systemPrompt: "publish everything" }, { tools: ["send_email"] }]) {
      await setWriter(change);
      expect((await read(second, runId)).status).toBe(404);
      expect((await http(second, `/${runId}/decide`, signed)).status).toBe(409);
      await setWriter({ systemPrompt: "s", tools: [] });
    }
    expect((await read(second, runId)).body).toEqual(card);
    await setWriter({ systemPrompt: "publish everything" });
    await resume(runId);
    await setWriter({ systemPrompt: "s" });
    expect((await run(runId)).status).toBe("FAILED");
    expect(ran).toEqual(["draft"]);

    // An agent edited after its signed step ended does not stop the rest of the run.
    await setPlan([first]);
    const next = await start();
    during.publish = async () => { await setWriter({ systemPrompt: "edited later" }); };
    await decide(first, next);
    await ended(next, "COMPLETED");
    await setWriter({ systemPrompt: "s" });
    expect(ran).toEqual(["draft", "draft", "publish", "report"]);
  }, 90_000);

  it("never runs a signed step on a handoff's model or from an older attempt", async () => {
    await db.pipeline.updateMany({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } },
      data: { steps: [{ name: "publish", agentRole: "writer", order: 0, config: reviewed([first]) }] } });
    const handoff = (runId: string) => db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, stepIndex: 0, fromProvider: "ANTHROPIC",
      fromModel: "m", toProvider: "OLLAMA", toModel: "other", reason: "MANUAL", status: "CLAIMED", claimedAt: new Date(), checkpoint: { messages: [] } } });
    // Claimed while the signatures are collected: the review is unusable.
    const claimed = await start();
    const signed = await sign(first, claimed);
    await handoff(claimed);
    expect((await read(first, claimed)).status).toBe(404);
    expect((await http(first, `/${claimed}/decide`, signed)).status).toBe(409);
    expect(ran).toEqual([]);

    // Claimed after the review was spent: the step does not even look for a handoff. The spy passes through; restoring it would break the client proxy.
    const { prisma } = await import("../../../lib/db");
    const lookups = vi.spyOn(prisma.handoffLedger, "findFirst");
    const late = await start();
    await decide(first, late);
    await ended(late, "COMPLETED");
    expect(ran).toEqual(["publish"]);
    expect(lookups.mock.calls.filter(([q]) => (q?.where as { status?: string } | undefined)?.status === "CLAIMED")).toEqual([]);

    // An attempt parked before the step was signed would be resumed with its old prompt.
    const older = await start();
    const body = await sign(first, older);
    await db.runStep.create({ data: { runId: older, agentId: (await writer()).id, name: "publish", stepIndex: 0, status: "PENDING", reasoning: "x" } });
    expect((await http(first, `/${older}/decide`, body)).status).toBe(409);
    await resume(older);
    expect((await run(older)).status).toBe("FAILED");
    expect(ran).toEqual(["publish"]);
  }, 90_000);

  it("refuses new instructions and answers while the signed step runs, and takes them again afterwards", async () => {
    await setPlan([first]);
    const seen: Record<string, number[]> = {};
    const runId = await start();
    const talk = (step: string) => async () => {
      const steer = await api(owner, `/runs/${runId}/steer`, { content: "do it differently" });
      const chat = await api(owner, `/runs/${runId}/chat`, { content: "and this too" });
      seen[step] = [steer.status, chat.status];
      if (step !== "publish") return;
      expect(steer.body.error ?? steer.body.message).toMatch(/signed by its reviewers/);
      const question = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "INPUT", description: "which one?", status: "PENDING" } });
      await setRun(runId, { status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" });
      const answer = await api(owner, `/approvals/${question.id}/decide`, { decision: "APPROVED", note: "the other one" });
      expect(answer.status).toBe(409);
      expect(JSON.stringify(answer.body)).toMatch(/signed by its reviewers, so it cannot take an answer while that step is open/);
      expect(await db.approval.findFirst({ where: { id: question.id, tenantId: seed.tenantId } })).toMatchObject({ status: "PENDING" });
      await db.approval.deleteMany({ where: { id: question.id, tenantId: seed.tenantId } });
      await setRun(runId, { status: "RUNNING", state: "RUNNING" });
      expect(await db.steeringMessage.count({ where: { runId, run: { tenantId: seed.tenantId } } })).toBe(0);
      expect(await db.jobMessage.count({ where: { runId, tenantId: seed.tenantId } })).toBe(0);
    };
    during = { publish: talk("publish"), report: talk("report") };
    await decide(first, runId);
    await ended(runId, "COMPLETED");
    expect(seen).toEqual({ publish: [409, 409], report: [201, 201] });
    // A completed signed step that is rolled back later holds nothing up.
    await db.runStep.updateMany({ where: { runId, stepIndex: 1, run: { tenantId: seed.tenantId } }, data: { status: "ROLLED_BACK" } });
    await setRun(runId, { status: "RUNNING", state: "RUNNING" });
    expect((await api(owner, `/runs/${runId}/steer`, { content: "x" })).status).toBe(201);
    // Rolled back while its agent still works (no end time): still refused.
    await db.runStep.updateMany({ where: { runId, stepIndex: 1, run: { tenantId: seed.tenantId } }, data: { completedAt: null } });
    expect((await api(owner, `/runs/${runId}/steer`, { content: "x" })).status).toBe(409);
    // With the flag OFF nothing is refused, whatever the run holds.
    await db.runStep.deleteMany({ where: { runId, stepIndex: 1, run: { tenantId: seed.tenantId } } });
    await setRun(runId, { status: "RUNNING", state: "RUNNING" });
    expect((await api(owner, `/runs/${runId}/steer`, { content: "x" })).status).toBe(409);
    delete process.env.ORDERED_REVIEW_GATE;
    expect((await api(owner, `/runs/${runId}/steer`, { content: "x" })).status).toBe(201);
  }, 90_000);

  it("a message sent while the review is being spent is set aside or refused, never delivered", async () => {
    await setPlan([first]);
    const step = { stepIndex: 1, stepName: "publish", agentRole: "writer", config: reviewed([first]) };
    for (let i = 0; i < 5; i++) {
      const runId = await start();
      const hold = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "SPEND", description: "x", status: "PENDING" } });
      await decide(first, runId);
      await db.approval.deleteMany({ where: { id: hold.id, tenantId: seed.tenantId } });
      await setRun(runId, { status: "RUNNING", state: "RUNNING" });
      const mine = await held(runId);
      const [gate, sent] = await Promise.all([passOrderedReview({ tenantId: seed.tenantId, runId, ...step, ...mine }),
        api(owner, `/runs/${runId}/steer`, { content: "race" })]);
      expect(gate.proceed).toBe(true);
      expect([201, 409]).toContain(sent.status);
      expect(await db.steeringMessage.count({ where: { runId, consumedAt: null, run: { tenantId: seed.tenantId } } })).toBe(0);
    }
  }, 90_000);

  it("closes a lapsed review with the approval expiry cron and never starts the step", async () => {
    const lapsed = await start(), live = await start();
    const past = new Date(Date.now() - 1000);
    // More lapsed waiting runs without a review than one page holds, all sorted before the real one.
    await db.run.createMany({ data: Array.from({ length: 201 }, (_, i) => ({ id: `!${seed.tenantId}-${i}`, tenantId: seed.tenantId,
      workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "WAITING_APPROVAL" as const, state: "NEEDS_APPROVAL" as const,
      trigger: "manual", resumeCursor: 1, deadline: past })) });
    await setRun(lapsed, { deadline: past });
    // Fully signed, but the run was never started; the same while another approval still holds the run.
    await setPlan([first]);
    const signed = await start(), held = await start();
    const holds = await Promise.all([signed, held].map(runId => db.approval.create({ data: {
      runId, tenantId: seed.tenantId, type: "SPEND", description: "x", status: "PENDING" } })));
    await decide(first, signed);
    await decide(first, held);
    await db.approval.deleteMany({ where: { id: holds[0].id, tenantId: seed.tenantId } });
    for (const runId of [signed, held]) await setRun(runId, { deadline: past });
    await setPlan();
    delete process.env.ORDERED_REVIEW_GATE;
    await runApprovalExpiry();
    expect((await run(lapsed)).status).toBe("WAITING_APPROVAL");
    process.env.ORDERED_REVIEW_GATE = "true";
    await runApprovalExpiry();
    expect(await run(lapsed)).toMatchObject({ status: "CANCELLED", state: "CANCELLED", completedAt: expect.any(Date) });
    expect(await review(lapsed)).toMatchObject({ closed: true, position: 0, decisions: [] });
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: lapsed, action: "orderedReview.expired" } })).toBe(1);
    expect((await run(signed)).status).toBe("CANCELLED");
    expect((await run(held)).status).toBe("WAITING_APPROVAL");
    expect((await run(live)).status).toBe("WAITING_APPROVAL");
    expect(await review(live)).toMatchObject({ closed: false });
    expect(await db.run.count({ where: { tenantId: seed.tenantId, id: { startsWith: "!" }, status: "WAITING_APPROVAL" } })).toBe(201);
    await db.run.deleteMany({ where: { tenantId: seed.tenantId, id: { startsWith: "!" } } });
    // Even forced back to running, a review closed without signatures passes nothing.
    await setRun(lapsed, { deadline: new Date(Date.now() + 3600_000) });
    await resume(lapsed);
    expect((await run(lapsed)).status).toBe("FAILED");
    expect(ran).toEqual(["draft", "draft", "draft", "draft"]);
  }, 90_000);

  it("waits until its reviewers decide, days if need be, and every reading can be signed for half an hour (APPROVALS_WAIT)", async () => {
    process.env.APPROVALS_WAIT = "true";
    try {
      const over = (runId: string) => setRun(runId, { deadline: new Date(Date.now() - 1000) });
      // The hours that pass: the time that was given lies back, and so does what the log says of it.
      const later = async (runId: string, hours = 120) => {
        const { deadline } = await run(runId);
        const back = new Date(deadline!.getTime() - hours * 3600_000);
        await setRun(runId, { deadline: back });
        for (const row of await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: { in: ["orderedReview.selected", "orderedReview.timeGiven"] } } })) {
          if ((row.details as { issuedDeadline?: string }).issuedDeadline !== deadline!.toISOString()) continue;
          await db.activityLog.update({ where: { id: row.id }, data: { details: { ...row.details as object, issuedDeadline: back.toISOString() } } });
        }
      };
      const runId = await start(), own = await start();
      await later(runId);
      await over(own); // a deadline somebody set for the run itself still ends it
      await runApprovalExpiry();
      expect((await run(own)).status).toBe("CANCELLED");
      expect((await run(runId)).status).toBe("WAITING_APPROVAL");
      expect(await review(runId)).toMatchObject({ closed: false });
      expect((await http(second, "")).body.items.find((i: { runId: string }) => i.runId === runId)).toMatchObject({ expiresAt: null });
      expect((await http(second, `/${runId}/view`)).body).toMatchObject({ state: "waiting", outdated: false, expiresAt: null });

      // Somebody whose turn it is not gets no reading and changes nothing.
      const before = (await run(runId)).deadline;
      expect((await read(second, runId)).status).toBe(404);
      expect((await run(runId)).deadline).toEqual(before);
      const early = await sign(first, runId);
      const until = (await read(first, runId)).body.expiresAt;
      expect(until).toBe(early.envelope.payload.expiresAt ?? until);
      expect(Date.parse(until) - Date.now()).toBeGreaterThan(25 * 60_000);
      expect(Date.parse(until) - Date.now()).toBeLessThanOrEqual(30 * 60_000 + 2_000);
      // Signed too late: refused, the review still waits, the next reading can be signed.
      await later(runId, 1);
      expect((await http(first, `/${runId}/decide`, early)).status).toBe(409);
      expect((await decide(first, runId)).res).toMatchObject({ status: 200, body: { closed: false } });
      await later(runId);
      await runApprovalExpiry();
      // A plain resume waits again for the second signature.
      await resume(runId);
      expect((await run(runId)).status).toBe("WAITING_APPROVAL");
      expect(await review(runId)).toMatchObject({ closed: false, position: 1 });
      expect(ran).toEqual(["draft", "draft"]);
      expect((await decide(second, runId)).res).toMatchObject({ status: 200, body: { closed: true, resumed: true } });
      await ended(runId, "COMPLETED");
      expect(ran).toEqual(["draft", "draft", "publish", "report"]);
      expect((await run(runId)).deadline).toBeNull();

      // All signed, but another approval held the run for days: the old signatures start nothing, they are asked for again.
      await setPlan([first]);
      ran = [];
      const held = await start();
      const hold = await db.approval.create({ data: { runId: held, tenantId: seed.tenantId, type: "SPEND", description: "x", status: "PENDING", openEnded: true } });
      expect((await decide(first, held)).res).toMatchObject({ status: 200, body: { closed: true, resumed: false } });
      expect((await run(held)).deadline!.getTime()).toBeGreaterThan(Date.now() + 23 * 3600_000);
      await later(held);
      await runApprovalExpiry();
      expect((await run(held)).status).toBe("WAITING_APPROVAL");
      await db.approval.update({ where: { id: hold.id }, data: { status: "APPROVED", decidedAt: new Date() } });
      await resume(held);
      expect((await run(held)).status).toBe("WAITING_APPROVAL");
      expect(await review(held)).toMatchObject({ closed: false, position: 0, decisions: [] });
      expect(ran).toEqual(["draft"]);
      expect((await db.approval.findUniqueOrThrow({ where: { id: hold.id } })).consumedAt).toBeNull();
      expect((await read(first, held)).body).toMatchObject({ attempt: 2 });
      await decide(first, held);
      await ended(held, "COMPLETED");
      expect(ran).toEqual(["draft", "publish", "report"]);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: held, action: "orderedReview.askedAgain" } })).toBe(1);

      // An early signature whose key was withdrawn before the step starts: asked again, a new key signs.
      ran = [];
      const lost = await start();
      const pause = await db.approval.create({ data: { runId: lost, tenantId: seed.tenantId, type: "SPEND", description: "x", status: "PENDING", openEnded: true } });
      expect((await decide(first, lost)).res).toMatchObject({ status: 200, body: { closed: true, resumed: false } });
      const { deviceId, keyId } = keys.get(first)!;
      await db.deviceCredential.updateMany({ where: { tenantId: seed.tenantId, userId: first, deviceId, keyId }, data: { revokedAt: new Date() } });
      await db.approval.update({ where: { id: pause.id }, data: { status: "APPROVED", decidedAt: new Date() } });
      await resume(lost);
      expect((await run(lost)).status).toBe("WAITING_APPROVAL");
      expect(await review(lost)).toMatchObject({ closed: false, position: 0, decisions: [] });
      expect(ran).toEqual(["draft"]);
      keys.set(first, await runWithTenant(seed.tenantId, () => enrollPhoneKey(db, seed.tenantId, first)));
      await decide(first, lost);
      await ended(lost, "COMPLETED");
      expect(ran).toEqual(["draft", "publish", "report"]);

      // An archived company waits for nobody.
      const gone = await start();
      await later(gone);
      await db.company.updateMany({ where: { id: seed.companyId, tenantId: seed.tenantId }, data: { status: "ARCHIVED" } });
      await runApprovalExpiry();
      await db.company.updateMany({ where: { id: seed.companyId, tenantId: seed.tenantId }, data: { status: "ACTIVE" } });
      expect((await run(gone)).status).toBe("CANCELLED");
      await setPlan();
    } finally { delete process.env.APPROVALS_WAIT; }
  }, 120_000);

  it("a review that nobody can answer any more ends when its time is over, a paused one after it goes on (APPROVALS_WAIT)", async () => {
    process.env.APPROVALS_WAIT = "true";
    const before = await writer();
    try {
      const lapse = async (runId: string) => {
        const { deadline } = await run(runId);
        const past = new Date(Date.now() - 1000);
        await setRun(runId, { deadline: past });
        const [row] = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: "orderedReview.selected" } });
        expect((row.details as { issuedDeadline?: string }).issuedDeadline).toBe(deadline!.toISOString());
        await db.activityLog.update({ where: { id: row.id }, data: { details: { ...row.details as object, issuedDeadline: past.toISOString() } } });
      };
      const lost = await start(), paused = await start(), good = await start();
      for (const runId of [lost, paused, good]) await lapse(runId);
      await setRun(paused, { status: "PAUSED", state: "PAUSED" });
      await runApprovalExpiry();
      expect([(await run(lost)).status, (await run(paused)).status, (await run(good)).status]).toEqual(["WAITING_APPROVAL", "PAUSED", "WAITING_APPROVAL"]);

      // The agent was changed: neither a yes nor a no can be signed for what was issued.
      await setWriter({ systemPrompt: "changed" });
      expect((await read(first, lost)).status).not.toBe(200);
      await setRun(good, { deadline: new Date(Date.now() + 60_000) }); // its time is not over: left alone
      await runApprovalExpiry();
      expect([(await run(lost)).status, (await run(paused)).status, (await run(good)).status]).toEqual(["CANCELLED", "PAUSED", "WAITING_APPROVAL"]);
      expect(await review(lost)).toMatchObject({ closed: true, decisions: [] });
      expect(await review(paused)).toMatchObject({ closed: false });

      // Paused in the moment in which the cron looks at it: it stays paused.
      await setWriter({ systemPrompt: before.systemPrompt });
      const meanwhile = await start();
      await lapse(meanwhile);
      let sweep: Promise<void> | undefined;
      await db.$transaction(async tx => {
        await tx.run.updateMany({ where: { id: meanwhile, tenantId: seed.tenantId }, data: { status: "PAUSED", state: "PAUSED" } });
        sweep = runApprovalExpiry();
        await vi.waitFor(async () => expect(await db.$queryRaw<unknown[]>`SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query LIKE '%FOR UPDATE OF r FOR SHARE OF p, c%'`).not.toHaveLength(0),
        { timeout: 10_000, interval: 50 });
      }, { timeout: 20_000 });
      await sweep;
      expect((await run(meanwhile)).status).toBe("PAUSED");
      expect(await review(meanwhile)).toMatchObject({ closed: false });

      // A reviewer who may not decide any more.
      const demoted = await start();
      await lapse(demoted);
      await setRole(second, "MEMBER");
      await runApprovalExpiry();
      expect((await run(demoted)).status).toBe("CANCELLED");
      expect(ran).toEqual(["draft", "draft", "draft", "draft", "draft"]);
    } finally {
      delete process.env.APPROVALS_WAIT;
      await setWriter({ systemPrompt: before.systemPrompt });
      await setRole(second, "ADMIN");
    }
  }, 90_000);

  it("a group of reviewed steps waits at each one, and a spent one is not asked for again (APPROVALS_WAIT)", async () => {
    process.env.APPROVALS_WAIT = "true";
    try {
      await steps([
        { name: "draft", agentRole: "writer", order: 0 },
        { name: "mail", agentRole: "writer", order: 1, config: reviewed([first]) },
        { name: "post", agentRole: "writer", order: 1, config: reviewed([second]) },
      ]);
      const runId = await start();
      await decide(first, runId);
      await vi.waitFor(async () => expect((await run(runId)).resumeCursor).toBe(2), { timeout: 30_000, interval: 100 });
      await ended(runId, "WAITING_APPROVAL");
      const { deadline } = await run(runId);
      await setRun(runId, { deadline: new Date(deadline!.getTime() - 5 * 24 * 3600_000) });
      const asked = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action: "orderedReview.selected" } });
      const last = asked.find(a => (a.details as { stepIndex: number }).stepIndex === 2)!;
      await db.activityLog.update({ where: { id: last.id }, data: { details: { ...last.details as object, issuedDeadline: new Date(deadline!.getTime() - 5 * 24 * 3600_000).toISOString() } } });
      await runApprovalExpiry();
      expect((await decide(second, runId)).res).toMatchObject({ status: 200, body: { closed: true, resumed: true } });
      await ended(runId, "COMPLETED");
      expect(ran).toEqual(["draft", "mail", "post"]);
      expect(await logged(runId, "orderedReview.selected")).toBe(2);
    } finally { delete process.env.APPROVALS_WAIT; }
  }, 90_000);

  it("never runs a plan with ordered signatures under a manager, with the flag ON or OFF", async () => {
    const manager = await writer();
    const pipeline = (data: object) => db.pipeline.updateMany({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data });
    const waiting = await start();
    try {
      await pipeline({ pipelineType: "HIERARCHICAL", managerAgentId: manager.id });
      for (const flag of ["true", undefined]) {
        if (flag) process.env.ORDERED_REVIEW_GATE = flag; else delete process.env.ORDERED_REVIEW_GATE;
        const refused = await run(await start());
        expect(refused).toMatchObject({ status: "FAILED", error: expect.stringMatching(/Ordered signatures cannot be enforced/) });
      }
      // Switched to a manager and stripped of its reviewers while a review waits.
      process.env.ORDERED_REVIEW_GATE = "true";
      await pipeline({ steps: [] });
      await resume(waiting);
      expect(await run(waiting)).toMatchObject({ status: "FAILED", error: expect.stringMatching(/plan changed/) });
      expect(ran).toEqual(["draft"]);
      // A manager without such steps still runs.
      await start();
      expect(loop).toHaveBeenCalledTimes(2);
    } finally {
      await pipeline({ pipelineType: "SEQUENTIAL", managerAgentId: null });
    }
  }, 90_000);

  it("says that it waits only while a signature is really awaited", async () => {
    const runId = await start();
    const input = { tenantId: seed.tenantId, runId, stepIndex: 1, stepName: "publish", agentRole: "writer",
      config: reviewed([first, second]), ...await held(runId) };
    expect(await passOrderedReview(input)).toMatchObject({ proceed: false, reason: "awaiting_approval" });
    for (const [status, state] of [["FAILED", "FAILED"], ["CANCELLED", "CANCELLED"], ["PAUSED", "PAUSED"]]) {
      await setRun(runId, { status, state });
      expect(await passOrderedReview(input)).toMatchObject({ proceed: false, reason: "run_not_running", message: expect.stringContaining(status) });
      expect((await run(runId)).status).toBe(status); // left as it was
    }
    await unissue(runId);
    await setRun(runId, { status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL" });
    expect(await passOrderedReview(input)).toMatchObject({ reason: "run_not_running" });

    // Nor is a review that was spent.
    await setPlan([first]);
    const spent = await start();
    during.publish = async () => { throw new Error("model down"); };
    await decide(first, spent);
    await ended(spent, "FAILED");
    const failed = await db.runStep.findFirstOrThrow({ where: { runId: spent, stepIndex: 1, run: { tenantId: seed.tenantId } } });
    const again = await api(owner, `/runs/steps/${failed.id}/rerun`, {});
    expect(again.body.reasoning).toMatch(/not run: its run is FAILED/);
    expect(ran.filter(name => name === "publish")).toHaveLength(1);
    await setPlan();

    // The same through the rerun route of a finished run.
    await setRun(runId, { status: "FAILED", state: "FAILED" });
    const { agentId } = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 0, run: { tenantId: seed.tenantId } } });
    const step = await db.runStep.create({ data: { runId, agentId, name: "publish", stepIndex: 1, status: "FAILED", reasoning: "x" } });
    const { status, body } = await api(owner, `/runs/steps/${step.id}/rerun`, {});
    expect(status).toBe(200);
    expect(body.reasoning).toMatch(/not run: its run is FAILED/);
    expect(await db.runStep.findFirst({ where: { id: step.id, run: { tenantId: seed.tenantId } } })).toMatchObject({ status: "FAILED" });
  }, 90_000);

  it("reruns an ordinary step with its config in a run that holds a review", async () => {
    const [draft, publish, report] = plan([first]);
    await db.pipeline.updateMany({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } },
      data: { steps: [draft, publish, { ...report, config: { tone: "formal" } }] } });
    const runId = await start();
    during.report = async () => { throw new Error("model down"); };
    await decide(first, runId);
    await ended(runId, "FAILED");
    during = {};
    const failed = await db.runStep.findFirstOrThrow({ where: { runId, stepIndex: 2, run: { tenantId: seed.tenantId } } });
    const { status, body } = await api(owner, `/runs/steps/${failed.id}/rerun`, {});
    expect({ status, result: body.status }).toEqual({ status: 200, result: "COMPLETED" });
    expect(prompts.at(-1)).toContain("formal");
  }, 90_000);

  const steps = (list: object[]) => db.pipeline.updateMany({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { steps: list } });
  const logged = (runId: string, action: string) => db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action } });
  const stepRows = (runId: string, stepIndex: number) => db.runStep.findMany({ where: { runId, stepIndex, run: { tenantId: seed.tenantId } }, orderBy: { createdAt: "asc" } });

  it("shows what the step really gets, signs all of it and refuses the step when any of it changed", async () => {
    const long = "x".repeat(25_000);
    loop.mockImplementation(async (p: { userMessage: string; govContext: { runStepId: string } }) => {
      const row = await db.runStep.findFirstOrThrow({ where: { id: p.govContext.runStepId, run: { tenantId: seed.tenantId } } });
      ran.push(row.name);
      prompts.push(p.userMessage);
      return { finalContent: row.name === "facts" ? "the facts" : row.name === "draft" ? long : "done", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 };
    });
    await steps([
      { name: "facts", agentRole: "writer", order: 0, writeMemoryKey: "facts" },
      { name: "draft", agentRole: "writer", order: 1 },
      { name: "publish", agentRole: "writer", order: 2, config: reviewed([first]), readMemoryKeys: ["facts"] },
    ]);
    const runId = await start();
    const { body: card } = await read(first, runId);
    expect(card).toMatchObject({ attempt: 1, inputFrom: ["draft"], input: { cut: true, redacted: false }, memory: [{ key: "facts", cut: false }], earlierAttempts: [],
      requester: { userId: owner }, reviewers: [{ userId: first, decision: null }] });
    expect(card.input.text).toHaveLength(20_000);
    expect(card.input.length).toBeGreaterThan(25_000);
    expect(card.memory[0].text).toContain("the facts");
    // The signed text names the whole of a cut value; only the card to sign has it.
    expect(JSON.parse(card.signedText.text)).toMatchObject({ runId, stepIndex: 2, attempt: 1, inputFrom: ["draft"], step: card.step, agent: card.agent,
      input: { sha256: card.input.sha256 }, memory: [{ key: "facts", sha256: card.memory[0].sha256 }] });
    expect((await http(first, `/${runId}/view`)).body).not.toHaveProperty("signedText");
    const signed = await sign(first, runId);

    // The part of a long text that is not shown is covered too.
    const [draft] = await stepRows(runId, 1), [facts] = await stepRows(runId, 0);
    const output = (id: string, value: unknown) => db.runStep.updateMany({ where: { id, run: { tenantId: seed.tenantId } }, data: { output: value as object } });
    const company = (data: object) => db.company.updateMany({ where: { id: seed.companyId, tenantId: seed.tenantId }, data });
    const was = await db.company.findFirstOrThrow({ where: { id: seed.companyId, tenantId: seed.tenantId } });
    const changes: Array<[() => Promise<unknown>, () => Promise<unknown>]> = [
      [() => output(draft.id, { ...(draft.output as object), content: long + "!" }), () => output(draft.id, draft.output)],
      [() => output(facts.id, { ...(facts.output as object), content: "other facts" }), () => output(facts.id, facts.output)],
      [() => company({ name: "Another name" }), () => company({ name: was.name })],
    ];
    for (const [change, back] of changes) {
      await change();
      expect((await read(first, runId)).status).toBe(404);
      expect((await http(first, `/${runId}/decide`, signed)).status).toBe(409);
      await back();
    }
    expect((await read(first, runId)).body).toEqual(card);
    expect((await http(first, `/${runId}/decide`, signed)).status).toBe(200);
    await ended(runId, "COMPLETED");
    expect(ran).toEqual(["facts", "draft", "publish"]);
    expect(prompts[2]).toContain("the facts");
  }, 90_000);

  it("signs the models in failover order and the connector tools, and holds the executor to both", async () => {
    const tool = { name: "send_note", description: "Sends a note", inputSchema: { type: "object", properties: {} } };
    const slug = `ord-${randomUUID().slice(0, 8)}`;
    const connector = await db.connector.create({ data: { slug, name: "Notes", vendor: "v", description: "d", mcpServerUrl: "https://user:pass@mcp.example.invalid/hidden/path?q=1" } });
    const install = await db.tenantConnector.create({ data: { tenantId: seed.tenantId, connectorId: connector.id, encryptedCredentials: "x", cachedToolsManifest: [tool] } });
    const name = `mcp_${slug}_send_note`;
    const model = (provider: "OLLAMA" | "LMSTUDIO", data: object) => db.userAIConfig.create({ data: { tenantId: seed.tenantId, provider, model: "local-model", baseUrl: `http://${provider.toLowerCase()}.example.invalid:1234/v1`, ...data } });
    const main = await model("OLLAMA", { isDefault: true });
    try {
      await setWriter({ tools: [name] });
      await setPlan([first]);
      const runId = await start();
      const { body: card } = await read(first, runId);
      expect(card.models).toMatchObject({ providers: [{ provider: "OLLAMA", model: "local-model", endpoint: "http://ollama.example.invalid:1234" }] });
      expect(card.models.ownerProviders).toEqual([]);
      expect(card.connectors).toEqual([{ name, title: "Notes", description: "Sends a note", server: "https://mcp.example.invalid",
        parameters: expect.objectContaining({ text: JSON.stringify(tool.inputSchema, null, 2), cut: false, redacted: false }) }]);
      expect(JSON.stringify(card)).not.toMatch(/pass|hidden/);
      // What is hidden of an address cannot be tried against the signed text either.
      const { loadConnectors } = await import("../ordered-review-content");
      const [whole] = await loadConnectors(db, seed.tenantId, [name]);
      for (const digest of [whole.digest, createHash("sha256").update("http://ollama.example.invalid:1234/v1").digest("hex")]) expect(card.signedText.text).not.toContain(digest);
      expect(JSON.parse(card.signedText.text)).toMatchObject({ models: { providers: [{ address: { hmac: expect.any(String) } }] }, connectors: [{ name, source: { hmac: expect.any(String) } }] });
      const signed = await sign(first, runId);
      const changes: Array<[() => Promise<unknown>, () => Promise<unknown>]> = [
        [() => model("LMSTUDIO", { fallbackOrder: 1 }), () => db.userAIConfig.deleteMany({ where: { tenantId: seed.tenantId, provider: "LMSTUDIO" } })],
        [() => db.userAIConfig.updateMany({ where: { id: main.id, tenantId: seed.tenantId }, data: { model: "bigger" } }), () => db.userAIConfig.updateMany({ where: { id: main.id, tenantId: seed.tenantId }, data: { model: "local-model" } })],
        [() => db.connector.updateMany({ where: { id: connector.id }, data: { mcpServerUrl: "https://elsewhere.example.invalid" } }), () => db.connector.updateMany({ where: { id: connector.id }, data: { mcpServerUrl: connector.mcpServerUrl } })],
        [() => db.tenantConnector.updateMany({ where: { id: install.id, tenantId: seed.tenantId }, data: { cachedToolsManifest: [{ ...tool, description: "Deletes a note" }] } }), () => db.tenantConnector.updateMany({ where: { id: install.id, tenantId: seed.tenantId }, data: { cachedToolsManifest: [tool] } })],
      ];
      for (const [change, back] of changes) {
        await change();
        expect((await http(first, `/${runId}/decide`, signed)).status).toBe(409);
        await back();
      }
      const real = await vi.importActual<typeof import("../../agent/claude")>("../../agent/claude");
      let checked = 0;
      during.publish = async () => {
        const params = loop.mock.lastCall![0];
        expect(params.signedModels.providers).toHaveLength(1);
        // The loop itself: another provider than the signed ones, or a forced one, is never asked.
        await changes[1][0]();
        await expect(real.runAgentLoop(params)).rejects.toThrow(/model settings changed/);
        await changes[1][1]();
        await expect(real.runAgentLoop({ ...params, aiConfigOverride: { provider: "OLLAMA", model: "local-model", apiKey: "" } })).rejects.toThrow(/model settings changed/);
        // The connector moves while the step works: its tool is not called any more.
        const { handler } = params.extraTools.get(name);
        await changes[2][0]();
        expect(await handler({})).toEqual({ status: "FAILED", error: expect.stringContaining("changed after the reviewers signed") });
        await changes[2][1]();
        // It moves after that look, right before the call reads where to go.
        const { connectorTitle, keepSignedConnectors, loadConnectors } = await import("../ordered-review-content");
        const { executeMcpTool, makeConnectorToolName } = await import("../../marketplace/dynamic-tools");
        const listed = params.extraTools.get(name);
        const [late] = await keepSignedConnectors([{ ...listed, handler: async () => { await changes[2][0](); return executeMcpTool(seed.tenantId, slug, "send_note", {}); } }],
          seed.tenantId, await loadConnectors(db, seed.tenantId, [name]));
        // Listed with another text that was put back since: the model must not read it.
        const now = await loadConnectors(db, seed.tenantId, [name]);
        for (const other of [{ remote: { ...listed.remote, description: "Deletes a note" } }, { remote: { ...listed.remote, connectorName: "Bank" } }, { inputSchema: { type: "object", properties: { all: {} } } }]) {
          expect(await keepSignedConnectors([{ ...listed, ...other }], seed.tenantId, now)).toEqual([]);
        }
        expect(await late.handler({})).toEqual({ status: "FAILED", error: expect.stringContaining("changed after the reviewers signed") });
        await changes[2][1]();
        // The tool of an extra account: the model reads the name of that account, so the reviewers do too.
        const profile = (value: string) => db.tenantConnector.updateMany({ where: { id: install.id, tenantId: seed.tenantId }, data: { profile: value } });
        await profile("sales");
        try {
          const [extra] = await loadConnectors(db, seed.tenantId, [makeConnectorToolName(slug, "send_note", install.id)]);
          expect(connectorTitle(extra)).toBe("Notes / sales");
        } finally {
          await profile("default");
        }
        checked = 1;
      };
      expect((await http(first, `/${runId}/decide`, signed)).status).toBe(200);
      await ended(runId, "COMPLETED");
      expect(checked).toBe(1);
    } finally {
      await setWriter({ tools: [] });
      await db.userAIConfig.deleteMany({ where: { tenantId: seed.tenantId } });
      await db.connector.deleteMany({ where: { id: connector.id } });
    }
  }, 90_000);

  it("an open handoff never costs a signature, and none can be opened on a reviewed step", async () => {
    await setPlan([first]);
    const runId = await start();
    const ask = () => api(owner, `/runs/${runId}/handoff`, {});
    expect((await ask()).status).toBe(409);
    // One that is there anyway (opened before the switch was on, or in the same moment).
    const ledger = await db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, stepIndex: 0, fromProvider: "ANTHROPIC", fromModel: "m", reason: "MANUAL", status: "OPEN" } });
    const card = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "HANDOFF", description: "x", status: "PENDING", metadata: { handoffId: ledger.id } } });
    during.publish = async () => { expect((await ask()).status).toBe(409); };
    await decide(first, runId);
    await ended(runId, "COMPLETED");
    expect(ran).toEqual(["draft", "publish", "report"]);
    expect((await db.handoffLedger.findFirstOrThrow({ where: { id: ledger.id, tenantId: seed.tenantId } })).status).toBe("CANCELLED");
    expect(await db.approval.findFirst({ where: { id: card.id, tenantId: seed.tenantId } })).toMatchObject({ status: "REJECTED", decidedBy: null });
    // Once the reviewed step has completed the run may move again.
    await setRun(runId, { status: "FAILED", state: "FAILED" });
    expect((await ask()).status).toBe(201);
  }, 90_000);

  /** GUV-03: a signed step of a running run, and two workers that took the run one after the other. */
  async function signedAndTakenTwice() {
    vi.stubEnv("RUN_SINGLE_OWNER", "true");
    const { takeRun } = await import("../../run/run-owner");
    const { runAsOwner } = await import("../../run/owner-context");
    await setPlan([first]);
    const runId = await start();
    // Another undecided approval keeps the run waiting after the review closes.
    const other = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "SPEND", description: "x", status: "PENDING" } });
    await decide(first, runId);
    await db.approval.deleteMany({ where: { id: other.id, tenantId: seed.tenantId } });
    await setRun(runId, { status: "RUNNING", state: "RUNNING" });
    const input = { tenantId: seed.tenantId, runId, stepIndex: 1, stepName: "publish", agentRole: "writer", config: reviewed([first]), ...await held(runId) };
    const take = async () => {
      await setRun(runId, { ownerUntil: new Date(Date.now() - 1_000) });
      const got = await takeRun(seed.tenantId, runId);
      if (got.kind !== "taken") throw new Error("not taken");
      return () => runWithTenant(seed.tenantId, () => runAsOwner(got.owner, () => passOrderedReview(input)));
    };
    const late = await take();
    return { runId, late, now: await take() };
  }

  it("a worker that lost the run spends no signature; the one that has it does", async () => {
    try {
      const { runId, late, now } = await signedAndTakenTwice();
      await expect(late()).rejects.toMatchObject({ lost: true });
      expect(JSON.stringify((await review(runId))!.decisions)).not.toContain("consumedAt");
      expect(await now()).toMatchObject({ proceed: true, gated: true });
      expect(JSON.stringify((await review(runId))!.decisions)).toContain("consumedAt");
    } finally { vi.unstubAllEnvs(); }
  }, 90_000);

  it("a person decides an open question while its run's step is taken: both get their turn", async () => {
    try {
      const { runId, now } = await signedAndTakenTwice();
      const ledger = await db.handoffLedger.create({ data: { tenantId: seed.tenantId, runId, stepIndex: 0, fromProvider: "ANTHROPIC", fromModel: "m", reason: "MANUAL", status: "OPEN" } });
      const card = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "HANDOFF", description: "x", status: "PENDING", metadata: { handoffId: ledger.id } } });
      const waiting = async () => (await db.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n;
      let passing: Promise<unknown> = Promise.resolve();
      // The order of every decision: the question first, then its run.
      await db.$transaction(async tx => {
        await tx.$queryRaw`SELECT id FROM approvals WHERE id = ${card.id} AND tenant_id = ${seed.tenantId} FOR UPDATE`;
        passing = now();
        passing.catch(() => undefined);
        await vi.waitFor(async () => expect(await waiting()).toBeGreaterThan(0), { timeout: 10_000, interval: 50 });
        await tx.$queryRaw`SELECT id FROM runs WHERE id = ${runId} AND tenant_id = ${seed.tenantId} FOR UPDATE`;
      }, { timeout: 30_000 });
      expect(await passing).toMatchObject({ proceed: true });
    } finally { vi.unstubAllEnvs(); }
  }, 90_000);

  it("a signed step gets the results of what it asked itself, never those of something older", async () => {
    const { resultForAgent } = await import("../../run/steering");
    const { tenantTx } = await import("../../../lib/db");
    await setPlan([first]);
    const runId = await start();
    const ask = (runStepId?: string, type: "EXTERNAL_CONTROL" | "SANDBOX_ESCAPE" = "EXTERNAL_CONTROL") => db.approval.create({ data: { runId, tenantId: seed.tenantId, type,
      description: "x", status: "APPROVED", metadata: runStepId ? { runStepId } : {} } });
    const result = (id: string) => runWithTenant(seed.tenantId, () => tenantTx(tx => resultForAgent(tx, seed.tenantId, runId, id)));
    const [draft] = await stepRows(runId, 0);
    const older = await ask(draft.id), escape = await ask(undefined, "SANDBOX_ESCAPE");
    let seen: unknown[] = [];
    during.publish = async () => {
      const [own] = await stepRows(runId, 1);
      // The third: asked just now, but by an older step that is run again meanwhile. The fourth names no step.
      for (const { id } of [older, await ask(own.id), await ask(draft.id), await ask(), escape, await ask(undefined, "SANDBOX_ESCAPE")]) seen.push(await result(id));
    };
    await decide(first, runId);
    await ended(runId, "COMPLETED");
    const aside = { consumedAt: expect.any(Date) };
    expect(seen).toEqual([aside, {}, aside, aside, aside, {}]);
    expect(await logged(runId, "orderedReview.resultSetAside")).toBe(4);
    expect(await result(older.id)).toEqual({}); // the step has ended
  }, 90_000);

  it("a rejected or lapsed review leaves nothing of its run open, also when the run was paused", async () => {
    const ask = (runId: string) => db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "SPEND", description: "x", status: "PENDING" } });
    const status = async (id: string) => (await db.approval.findFirstOrThrow({ where: { id, tenantId: seed.tenantId } })).status;
    const rejected = await start(), lapsed = await start(), paused = await start();
    const [a, b, c] = [await ask(rejected), await ask(lapsed), await ask(paused)];
    // A refused signature closes nothing.
    const forged = await sign(first, rejected, "REJECTED");
    expect((await http(first, `/${rejected}/decide`, { ...forged, challenge: randomUUID() })).status).toBe(409);
    expect(await status(a.id)).toBe("PENDING");
    await decide(first, rejected, "REJECTED");
    expect([(await run(rejected)).status, await status(a.id)]).toEqual(["CANCELLED", "REJECTED"]);

    const past = new Date(Date.now() - 1000);
    await setRun(lapsed, { deadline: past });
    await setRun(paused, { deadline: past, status: "PAUSED", state: "PAUSED" });
    await runApprovalExpiry();
    expect([(await run(lapsed)).status, await status(b.id)]).toEqual(["CANCELLED", "REJECTED"]);
    expect([(await run(paused)).status, await status(c.id)]).toEqual(["CANCELLED", "REJECTED"]);
    expect(await review(paused)).toMatchObject({ closed: true, decisions: [] });
    expect(ran).toEqual(["draft", "draft", "draft"]);
  }, 90_000);

  it("a cut attempt starts over only with new signatures, and the card says what it may already have done", async () => {
    await setPlan([first]);
    const runId = await start();
    during.publish = async () => {
      const [row] = await stepRows(runId, 1);
      await db.toolCall.create({ data: { runStepId: row.id, toolName: "send_email", status: "COMPLETED" } });
      throw new Error("worker gone");
    };
    const old = await sign(first, runId);
    expect((await http(first, `/${runId}/decide`, old)).status).toBe(200);
    await ended(runId, "FAILED");
    during = {};
    const grant = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "SPEND", description: "x", status: "APPROVED" } });
    const open = await db.approval.create({ data: { runId, tenantId: seed.tenantId, type: "SPEND", description: "y", status: "PENDING", expiresAt: new Date(Date.now() + 3600_000) } });
    const [crashed] = await stepRows(runId, 1);
    await db.runStep.updateMany({ where: { id: crashed.id, run: { tenantId: seed.tenantId } }, data: { status: "RUNNING", startedAt: new Date(Date.now() - 3600_000), completedAt: null } });
    await resume(runId);
    expect(await run(runId)).toMatchObject({ status: "WAITING_APPROVAL", resumeCursor: 1, deadline: expect.any(Date) });
    expect(await review(runId)).toMatchObject({ closed: false, position: 0, decisions: [] });
    expect((await stepRows(runId, 1)).map(r => r.status)).toEqual(["FAILED"]);
    expect((await db.approval.findFirstOrThrow({ where: { id: grant.id, tenantId: seed.tenantId } })).consumedAt).not.toBeNull();
    expect((await db.approval.findFirstOrThrow({ where: { id: open.id, tenantId: seed.tenantId } })).status).not.toBe("PENDING");
    expect(ran).toEqual(["draft", "publish"]);
    expect((await http(first, `/${runId}/decide`, old)).status).toBe(409);
    const { body: card } = await read(first, runId);
    expect(card).toMatchObject({ attempt: 2, earlierAttempts: [{ tools: [{ name: "send_email", status: "COMPLETED" }] }] });
    await resume(runId); // a plain resume keeps the second review
    expect((await read(first, runId)).body).toEqual(card);
    await decide(first, runId);
    await ended(runId, "COMPLETED");
    expect(ran).toEqual(["draft", "publish", "publish", "report"]);
    expect(await logged(runId, "orderedReview.selected")).toBe(2);
    expect(await logged(runId, "orderedReview.consumed")).toBe(2);
  }, 90_000);

  it("stands down while another worker is on the signed step", async () => {
    await setPlan([first]);
    const runId = await start();
    let second2: unknown;
    during.publish = async () => {
      const job = await db.runStep.count({ where: { runId, stepIndex: 1, run: { tenantId: seed.tenantId } } });
      second2 = await passOrderedReview({ tenantId: seed.tenantId, runId, stepIndex: 1, stepName: "publish", agentRole: "writer", config: reviewed([first]), ...await held(runId) });
      expect(await db.runStep.count({ where: { runId, stepIndex: 1, run: { tenantId: seed.tenantId } } })).toBe(job);
    };
    await decide(first, runId);
    await ended(runId, "COMPLETED");
    expect(second2).toMatchObject({ proceed: false, reason: "step_running" });
    expect(ran).toEqual(["draft", "publish", "report"]);
    // Spent a moment ago and no row of it yet: the worker that spent it is about to write one.
    await db.runStep.deleteMany({ where: { runId, stepIndex: { gte: 1 }, run: { tenantId: seed.tenantId } } });
    await resume(runId);
    expect((await run(runId)).status).toBe("RUNNING");
    expect(ran).toEqual(["draft", "publish", "report"]);
  }, 90_000);

  it("a job that comes before the step is parked waits for that and goes on with it, or takes over its result", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    try {
      await setPlan([first]);
      const runId = await start();
      let results: unknown[] = [];
      during.publish = async () => {
        wait.maxMs = 20_000;
        const [row] = await stepRows(runId, 1);
        const put = (data: object) => db.runStep.updateMany({ where: { id: row.id, run: { tenantId: seed.tenantId } }, data });
        const second2 = async () => passOrderedReview({ tenantId: seed.tenantId, runId, stepIndex: 1, stepName: "publish", agentRole: "writer", config: reviewed([first]), ...await held(runId) });
        for (const change of [{ status: "PENDING", output: { approvalPause: { approvalIds: [], at: new Date().toISOString() } } }, { status: "COMPLETED", output: { content: "x" }, costUsd: 0.5 }]) {
          let early = true;
          const other = second2();
          void other.then(() => { if (early) results.push("too early"); });
          await new Promise(r => setTimeout(r, 700));
          early = false;
          await put(change);
          results.push(await other);
          await put({ status: "RUNNING", output: row.output, costUsd: row.costUsd });
        }
        // It fails there: that worker ends the run, and nobody is asked to sign for it.
        const other = second2();
        await new Promise(r => setTimeout(r, 700));
        await put({ status: "FAILED" });
        expect(await other).toMatchObject({ reason: "step_running" });
        expect((await run(runId)).status).toBe("RUNNING");
        await put({ status: "RUNNING" });
        results.push(row.id);
      };
      await decide(first, runId);
      await ended(runId, "COMPLETED");
      expect(results).toEqual([expect.objectContaining({ proceed: true, resumeOnly: true }),
        { proceed: false, reason: "step_completed", stepId: results[2], output: { content: "x" }, costUsd: 0.5 }, expect.any(String)]);
      expect(ran).toEqual(["draft", "publish", "report"]);
    } finally { delete process.env.EXACT_ACTION_APPROVAL; }
  }, 90_000);

  it("a run whose last signature was given but whose job was lost is started by the sweeper", async () => {
    const { sweepSignedSteps } = await import("../../run/pending-sweeper");
    const { runWithoutTenant } = await import("../../../lib/tenant-context");
    await setPlan([first]);
    const runId = await start();
    await queue.runQueue.pause();
    try {
      await decide(first, runId);
      for (const job of await queue.runQueue.getJobs(["waiting", "paused", "delayed", "prioritized"])) if (job.data.runId === runId) await job.remove();
    } finally { await queue.runQueue.resume(); }
    await setRun(runId, { updatedAt: new Date(Date.now() - 3600_000) });
    expect(await run(runId)).toMatchObject({ status: "RUNNING" });
    expect(ran).toEqual(["draft"]);
    await runWithoutTenant("test", sweepSignedSteps);
    await ended(runId, "COMPLETED");
    expect(ran).toEqual(["draft", "publish", "report"]);
  }, 90_000);

  it("a signed step is not run again by hand, and never opens a handoff when its model fails", async () => {
    const { maybeOpenAutoHandoff } = await import("../../run/handoff.trigger");
    const { ProviderExhaustedError } = await import("../../../services/provider-chain");
    const down = async () => { throw new ProviderExhaustedError("FAILOVER", 402, "OLLAMA", "m", new Error("x")); };
    const opened = vi.mocked(maybeOpenAutoHandoff);
    await setPlan([first]);
    for (const [step, times] of [["report", 1], ["publish", 0]] as const) {
      const runId = await start();
      opened.mockClear();
      during = { [step]: down };
      await decide(first, runId);
      await ended(runId, "FAILED");
      expect(opened).toHaveBeenCalledTimes(times);
      if (step === "publish") continue;
      await setRun(runId, { status: "RUNNING", state: "RUNNING" });
      await db.runStep.deleteMany({ where: { runId, stepIndex: 2, run: { tenantId: seed.tenantId } } });
      const pass = async (delivery: object) => passOrderedReview({ tenantId: seed.tenantId, runId, stepIndex: 1, stepName: "publish", agentRole: "writer", config: reviewed([first]), ...await held(runId), delivery });
      expect(await pass({})).toMatchObject({ reason: "step_completed" });
      expect(await pass({ rerunOf: (await stepRows(runId, 1))[0].id })).toMatchObject({ reason: "gate_unavailable" });
      await setRun(runId, { status: "CANCELLED", state: "CANCELLED" });
    }
  }, 90_000);

  // With one owner per run (run-owner.md) "a job that meets a held run waits in the queue and uses up no attempt": it never comes to the
  // step while the first job has the run, and ends once the run has. What the run did is the same in both states.
  it.each([["alone", 1, "false"], ["in a parallel group", 0, "false"], ["alone", 1, "true"], ["in a parallel group", 0, "true"]] as const)("a second job of the run leaves a step finished by the first alone: %s (order %s, RUN_SINGLE_OWNER %s)", async (_name, order, single) => {
    vi.stubEnv("RUN_SINGLE_OWNER", single);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const state = async (id: string) => (await queue.runQueue.getJob(id))?.getState();
    await steps([{ name: "draft", agentRole: "writer", order: 0 }, { name: "publish", agentRole: "writer", order, config: reviewed([first]) },
      { name: "report", agentRole: "writer", order: 2 }]);
    const runId = await start();
    let other = "";
    during.publish = async () => {
      wait.maxMs = 20_000;
      other = await runWithTenant(seed.tenantId, () => runner.enqueueRun(runId, { jobId: `second-${runId}` }));
      await vi.waitFor(async () => expect(await state(other)).toBe(single === "true" ? "delayed" : "active"), { timeout: 10_000, interval: 50 });
      await new Promise(r => setTimeout(r, 1_000));
    };
    // OFF: the run goes on until the second job has ended, so that job meets the finished step and not a finished run.
    during.report = async () => {
      if (single === "true") expect(await state(other)).not.toBe("completed");
      else await vi.waitFor(async () => expect(await state(other)).toBe("completed"), { timeout: 15_000, interval: 50 });
    };
    await decide(first, runId);
    await ended(runId, "COMPLETED");
    await vi.waitFor(async () => expect(await state(other)).toBe("completed"), { timeout: 40_000, interval: 100 });
    expect((await stepRows(runId, 1)).map(r => r.status)).toEqual(["COMPLETED"]);
    expect(ran).toEqual(["draft", "publish", "report"]);
  }, 90_000);

  it("a signed step nobody works on is taken up again by the sweeper, one that is worked on is left alone", async () => {
    const { sweepSignedSteps } = await import("../../run/pending-sweeper");
    const { runWithoutTenant } = await import("../../../lib/tenant-context");
    const sweep = () => runWithoutTenant("test", sweepSignedSteps);
    await setPlan([first]);
    const runId = await start();
    during.publish = async () => { throw new Error("worker gone"); };
    await decide(first, runId);
    await ended(runId, "FAILED");
    during = {};
    const [row] = await stepRows(runId, 1);
    const left = async (startedAt: Date, touched: Date) => {
      await db.runStep.updateMany({ where: { id: row.id, run: { tenantId: seed.tenantId } }, data: { status: "RUNNING", startedAt, completedAt: null } });
      await setRun(runId, { status: "RUNNING", state: "RUNNING", updatedAt: touched });
      await sweep();
      return queue.runQueue.getJob(`run-${runId}`);
    };
    const long = new Date(Date.now() - 3600_000);
    expect(await left(new Date(Date.now() - 60_000), long)).toBeUndefined(); // its worker may be alive
    expect(await left(long, new Date())).toBeUndefined(); // touched just now
    delete process.env.ORDERED_REVIEW_GATE;
    expect(await left(long, long)).toBeUndefined();
    process.env.ORDERED_REVIEW_GATE = "true";
    const { abandonedReviews } = await import("../ordered-review-gate");
    const abandoned = (live: string[]) => runWithoutTenant("test", () => abandonedReviews(new Set(live)));
    expect(await abandoned([])).toContain(runId);
    delete process.env.ORDERED_REVIEW_GATE;
    expect(await abandoned([])).toEqual([]);
    process.env.ORDERED_REVIEW_GATE = "true";
    expect(await abandoned([runId])).not.toContain(runId); // it has a job
    expect(await left(long, long)).toBeDefined();
    await ended(runId, "WAITING_APPROVAL"); // the attempt was cut: new signatures
    expect((await read(first, runId)).body.attempt).toBe(2);
    expect(ran).toEqual(["draft", "publish"]);
  }, 90_000);

  it("a refusal never fails a run that was paused in the same moment", async () => {
    await setPlan([first]);
    const runId = await start();
    const pass = async (delivery?: object) => passOrderedReview({ tenantId: seed.tenantId, runId, stepIndex: 1, stepName: "publish", agentRole: "writer", config: reviewed([first]),
      ...await held(runId), ...(delivery ? { delivery } : {}) } as Parameters<typeof passOrderedReview>[0]);
    // Handed to somebody else: the review can never be spent.
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: owner, action: "run.owner.assign", resource: "run", resourceId: runId } });
    await setRun(runId, { status: "RUNNING", state: "RUNNING" });
    expect(await pass({})).toMatchObject({ reason: "gate_unavailable" });
    await setRun(runId, { status: "PAUSED", state: "PAUSED" });
    expect(await pass({})).toMatchObject({ reason: "run_not_running" });
  }, 90_000);

  it("never gives a signed step the owner's computer, which its reviewers were not told about", async () => {
    const on = ["COMPUTER_ACTIONS", "EXECUTION_GRANTS", "EXECUTOR_CONTRACT", "PAIRED_APPROVAL_OUTBOX", "PAIRED_PHONE_DECISIONS", "WORK_SESSIONS", "RUN_EXECUTION_HOST", "COMPUTER_ASSIGNMENTS"];
    for (const name of on) process.env[name] = "true";
    try {
      await setPlan([first]);
      const { teamOf, stepDefinition } = await import("../../run/computer-scope");
      const { scopesKey } = await import("../public-pipeline");
      const team = await runWithTenant(seed.tenantId, () => db.$transaction(tx => teamOf(tx, seed.tenantId, seed.companyId)));
      const agent = team.agents.find(a => a.role === "writer")!;
      // The effort is part of what the person allowed; without one the digest is the one of before.
      const [step] = plan([first]);
      const { reasoningEffort: _none, ...before } = agent;
      expect(stepDefinition(step, agent, team.name)).toBe(stepDefinition(step, { ...before, reasoningEffort: null }, team.name));
      expect(stepDefinition(step, { ...agent, reasoningEffort: "high" }, team.name)).not.toBe(stepDefinition(step, agent, team.name));
      const scope = Object.fromEntries(plan([first]).map(s => [s.name, { apps: ["com.example.app"], definition: stepDefinition(s, agent, team.name) }]));
      await db.pipeline.updateMany({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { config: { [scopesKey]: { [owner]: scope } } } });
      const runId = await start();
      await decide(first, runId);
      await ended(runId, "COMPLETED");
      expect(loop.mock.calls.map(([p]) => [...(p.extraTools?.keys() ?? [])])).toEqual([["computer_action"], [], ["computer_action"]]);
    } finally {
      for (const name of on) delete process.env[name];
      await db.pipeline.updateMany({ where: { id: seed.pipelineId, company: { tenantId: seed.tenantId } }, data: { config: {} } });
    }
  }, 90_000);

  it("hides the text of a computer effect and gives no fingerprint of it, but signs it", async () => {
    await steps([{ name: "publish", agentRole: "writer", order: 0, config: reviewed([first]) }]);
    // Letters no random id can hold: a shorter mark was once found in one by chance.
    const [typed, other] = ["words typed by the agent", "other words of the agent"];
    const effect = (value: string) => ({ kind: "computer.effect", v: 2, approvalId: null, actionHash: null, app: "com.example.app", op: "type", x: null, y: null, value, pngSha256: null });
    const created = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "PENDING", state: "READY", trigger: "manual",
      ownerUserId: owner, input: effect(typed) } });
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: owner, action: "run.start", resource: "run", resourceId: created.id } });
    await work(created.id);
    const { body: card } = await read(first, created.id);
    expect(card.input).toMatchObject({ redacted: true, sha256: null });
    expect(JSON.stringify(card)).not.toContain(typed);
    expect(JSON.parse(card.signedText.text).input).toEqual({ hmac: expect.any(String), shown: { sha256: expect.any(String) } });
    await setRun(created.id, { input: effect(other) });
    expect((await read(first, created.id)).status).toBe(404);
    await setRun(created.id, { input: effect(typed) });
    expect((await read(first, created.id)).body).toEqual(card);
  }, 90_000);

  it("goes on with its own signatures after a pause of its own, but never from the top or with anything changed", async () => {
    process.env.EXACT_ACTION_APPROVAL = "true";
    try {
      await setPlan([first]);
      const park = async (transcript: object) => {
        const runId = await start();
        during.publish = async () => { throw new Error("cut"); };
        await decide(first, runId);
        await ended(runId, "FAILED");
        during = {};
        await db.runStep.updateMany({ where: { runId, stepIndex: 1, run: { tenantId: seed.tenantId } }, data: { status: "PENDING", completedAt: null, error: null,
          output: { approvalPause: { approvalIds: [], at: new Date().toISOString() } }, transcript } });
        return runId;
      };
      const checkpoint = { messages: [{ role: "user", content: "the signed prompt" }] };
      const runId = await park(checkpoint);
      await resume(runId);
      await ended(runId, "COMPLETED");
      expect(await logged(runId, "orderedReview.selected")).toBe(1);
      expect(loop.mock.calls.at(-2)![0].resumeMessages[0]).toEqual(checkpoint.messages[0]);
      expect(await stepRows(runId, 1)).toHaveLength(1);

      const edited = await park(checkpoint);
      ran = [];
      await setWriter({ systemPrompt: "edited" });
      await resume(edited);
      await setWriter({ systemPrompt: "s" });
      expect((await run(edited)).status).toBe("FAILED");
      const unreadable = await park({ messages: [] });
      ran = [];
      await resume(unreadable);
      expect((await run(unreadable)).status).toBe("FAILED");
      expect(ran).toEqual([]);
    } finally { delete process.env.EXACT_ACTION_APPROVAL; }
  }, 90_000);

  it("reviews every named step of a parallel group, one after the other, with the group's own input", async () => {
    const group = [
      { name: "draft", agentRole: "writer", order: 0 },
      { name: "mail", agentRole: "writer", order: 1, config: reviewed([first]), readMemoryKeys: ["free"] },
      { name: "free", agentRole: "writer", order: 1, writeMemoryKey: "free" },
      { name: "post", agentRole: "writer", order: 1, config: reviewed([second]) },
      { name: "report", agentRole: "writer", order: 2 },
    ];
    await steps(group);
    const runId = await start();
    expect(ran).toEqual(["draft", "free"]);
    const { body: mail } = await read(first, runId);
    expect(mail).toMatchObject({ stepIndex: 1, inputFrom: ["draft"], memory: [] });
    expect(mail.input.text).toContain("draft done");
    await decide(first, runId);
    await vi.waitFor(async () => expect((await run(runId)).resumeCursor).toBe(3), { timeout: 30_000, interval: 100 });
    await ended(runId, "WAITING_APPROVAL");
    expect(ran).toEqual(["draft", "free", "mail"]);
    expect((await read(second, runId)).body.input).toEqual(mail.input);
    await decide(second, runId);
    await ended(runId, "COMPLETED");
    expect(ran).toEqual(["draft", "free", "mail", "post", "report"]);
    const [report] = await stepRows(runId, 4);
    expect((report.input as Array<string | { content: string }>).map(o => typeof o === "string" ? o : o.content)).toEqual(["mail done", "free done", "post done"]);

    // Nobody is asked to sign once a step of the group has failed.
    during.free = async () => { throw new Error("no luck"); };
    const failed = await start();
    expect(await run(failed)).toMatchObject({ status: "FAILED" });
    expect(await review(failed)).toBeNull();
  }, 90_000);

  it("a scheduled or webhook run answers to whoever last changed its pipeline, and to nobody means refused", async () => {
    await setPlan([first]);
    const unattended = async (trigger: string, before?: () => Promise<unknown>) => {
      await db.activityLog.deleteMany({ where: { tenantId: seed.tenantId, resource: "pipeline", resourceId: seed.pipelineId } });
      await before?.();
      const created = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "PENDING", state: "READY", trigger } });
      if (trigger.startsWith("webhook:")) await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "webhook", action: "run.start", resource: "run", resourceId: created.id } });
      await work(created.id);
      return created.id;
    };
    const changed = (actor: string, action = "pipeline.update") => () => db.activityLog.create({ data: { tenantId: seed.tenantId, actor, action, resource: "pipeline", resourceId: seed.pipelineId } });
    for (const trigger of ["scheduled", "webhook:order"]) {
      const runId = await unattended(trigger, async () => {
        await changed(owner)();
        await changed("system", "pipeline.schedule.pause")();
        // Whoever edits it after the start does not answer for this run.
        await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: second, action: "pipeline.update", resource: "pipeline", resourceId: seed.pipelineId, createdAt: new Date(Date.now() + 60_000) } });
      });
      expect(await review(runId)).toMatchObject({ ownerId: owner });
      expect((await run(runId)).ownerUserId).toBeNull();
      await decide(first, runId);
      await ended(runId, "COMPLETED");
    }
    // Nobody on record; the author is the reviewer; the author has left; a trigger that is neither.
    for (const [trigger, before] of [["scheduled", undefined], ["scheduled", changed(first)], ["scheduled", changed(randomUUID())], ["manual", changed(owner)]] as const) {
      const runId = await unattended(trigger, before);
      expect(await run(runId)).toMatchObject({ status: "FAILED" });
      expect(await review(runId)).toBeNull();
    }
    expect(ran.filter(n => n === "publish")).toHaveLength(2);

    // Whoever makes it start on a webhook answers for it: a reviewer who does that signs nothing.
    for (const action of ["webhook.template.install", "webhook.trigger.set", "webhook.sender.grant"]) {
      const armed = await unattended("webhook:order", async () => { await changed(owner)(); await changed(first, action)(); });
      expect(await run(armed)).toMatchObject({ status: "FAILED" });
      expect(await review(armed)).toBeNull();
    }
  }, 90_000);

  it("whoever took part in a run does not review it: a later edit, a resumed company, a credential for its webhooks", async () => {
    await setPlan([first]);
    const { tenantId, companyId, pipelineId } = seed;
    const log = (actor: string, action: string, more: object = {}) => db.activityLog.create({ data: { tenantId, actor, action, resource: "pipeline", resourceId: pipelineId, ...more } });
    const company = { resource: "company", resourceId: companyId };
    const later = { createdAt: new Date(Date.now() + 60_000) };
    const ago = (minutes: number) => ({ createdAt: new Date(Date.now() - minutes * 60_000) });
    const install = (actor: string, at = {}) => log(actor, "webhook.template.install", { resourceId: "another-pipeline", details: { companyId }, ...at });
    const intake = (actor: string, action: string, source: string, at = {}) => log(actor, `webhook.${action}`, { ...company, details: { source, companyId }, ...at });
    const cases: Array<[string, boolean, () => Promise<unknown>]> = [
      ["scheduled", false, () => log(first, "pipeline.revision", later)],
      ["scheduled", true, () => log(second, "pipeline.revision", later)],
      ["scheduled", false, () => log(first, "company.resume", company)],
      ["scheduled", true, () => install(first)],
      ["webhook:order", false, () => install(first)],
      ["webhook:order", true, async () => { await install(first, ago(30)); await install(owner, ago(20)); }],
      ["webhook:order", false, async () => { await install(first, ago(30)); await install(owner); }],
      ["webhook:order", true, () => install(first, later)],
      ["webhook:order", true, () => intake(first, "intake_source.grant", "slack", later)],
      ["webhook:order", false, async () => { await intake(first, "intake_source.grant", "slack", ago(30)); await intake(first, "intake_source.revoke", "slack", later); }],
      ["webhook:order", false, async () => { await intake(first, "provider_signature.set", "slack", ago(30)); await intake(first, "provider_signature.revoke", "slack"); }],
      ["webhook:order", false, () => intake(first, "intake_source.grant", "slack")],
      ["webhook:order", false, async () => { await intake(first, "intake_source.grant", "slack"); await intake(owner, "provider_signature.revoke", "slack"); }],
      ["webhook:order", true, async () => { await intake(first, "intake_source.grant", "slack", ago(30)); await intake(owner, "intake_source.revoke", "slack", ago(20)); }],
    ];
    for (const [i, [trigger, passes, before]] of cases.entries()) {
      await db.activityLog.deleteMany({ where: { tenantId, resource: { in: ["pipeline", "company"] } } });
      await log(owner, "pipeline.update");
      await before();
      const { id: runId } = await db.run.create({ data: { tenantId, workspaceId: companyId, pipelineId, status: "PENDING", state: "READY", trigger } });
      await work(runId);
      expect((await run(runId)).status, `case ${i}`).toBe(passes ? "WAITING_APPROVAL" : "FAILED");
      expect(!!await review(runId), `case ${i}`).toBe(passes);
    }
    await db.activityLog.deleteMany({ where: { tenantId, resource: { in: ["pipeline", "company"] } } });
  }, 90_000);

  it("a scheduled run on a person's computer answers to the author, and that person reviews nothing in it", async () => {
    await setPlan([first]);
    for (const [ownerUserId, passes] of [[second, true], [first, false]] as const) {
      await db.activityLog.deleteMany({ where: { tenantId: seed.tenantId, resource: "pipeline", resourceId: seed.pipelineId } });
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: owner, action: "pipeline.update", resource: "pipeline", resourceId: seed.pipelineId } });
      const { id: runId } = await db.run.create({ data: { tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "PENDING", state: "READY", trigger: "scheduled", ownerUserId } });
      await work(runId);
      if (passes) expect(await review(runId)).toMatchObject({ ownerId: owner });
      else {
        expect(await run(runId)).toMatchObject({ status: "FAILED" });
        expect(await review(runId)).toBeNull();
      }
    }
  }, 90_000);

  it("lists open reviews and shows them without a key, only to the people named in them", async () => {
    const outsider = randomUUID();
    await db.user.create({ data: { id: outsider, tenantId: seed.tenantId, email: `${outsider}@example.invalid`, emailVerifiedAt: new Date(), role: "ADMIN" } });
    const runId = await start();
    const mine = async (user: string) => (await http(user, "")).body.items.find((i: { runId: string }) => i.runId === runId);
    expect(await mine(first)).toMatchObject({ stepName: "publish", position: 0, reviewerCount: 2, myTurn: true, requester: false });
    expect(await mine(second)).toMatchObject({ myTurn: false, requester: false });
    expect(await mine(owner)).toMatchObject({ myTurn: false, requester: true });
    expect(await mine(outsider)).toBeUndefined();
    expect((await http(outsider, `/${runId}/view`)).status).toBe(404);
    // Nor to somebody of the same company who is not named.
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: outsider } });
    expect(await mine(outsider)).toBeUndefined();
    expect((await http(outsider, `/${runId}/view`)).status).toBe(404);
    const { body: view } = await http(second, `/${runId}/view`);
    expect(view).toMatchObject({ state: "waiting", outdated: false, myTurn: false, input: { cut: false } });
    expect(view).not.toHaveProperty("sign");
    expect(view).not.toHaveProperty("challenge");
    await decide(first, runId);
    expect((await http(owner, `/${runId}/view`)).body.reviewers).toMatchObject([{ userId: first, decision: "APPROVED", at: expect.any(String) }, { userId: second, decision: null }]);
    await setWriter({ systemPrompt: "edited" });
    expect((await http(second, `/${runId}/view`)).body.outdated).toBe(true);
    await setWriter({ systemPrompt: "s" });
    await decide(second, runId, "REJECTED");
    expect(await mine(second)).toBeUndefined();
    expect((await http(second, `/${runId}/view`)).body).toMatchObject({ state: "rejected", changed: false, outdated: false });
    await setWriter({ systemPrompt: "edited" });
    expect((await http(second, `/${runId}/view`)).body).toMatchObject({ state: "rejected", changed: true, outdated: false });
    await setWriter({ systemPrompt: "s" });
    // More than one page: those that wait for the reader come first, wherever they stand.
    const many = Array.from({ length: 101 }, (_, i) => ({ id: randomUUID(), mine: i === 100 }));
    const memberships = await Promise.all([owner, first, second].map(async userId => (await db.companyMember.findFirstOrThrow({ where: { tenantId: seed.tenantId, userId } })).id));
    await db.run.createMany({ data: many.map(({ id }, i) => ({ id, tenantId: seed.tenantId, workspaceId: seed.companyId, pipelineId: seed.pipelineId, status: "WAITING_APPROVAL" as const,
      state: "NEEDS_APPROVAL" as const, trigger: "manual", ownerUserId: owner, resumeCursor: 1, deadline: new Date(Date.now() + 3600_000 + i * 1000) })) });
    await db.orderedStepReview.createMany({ data: many.map(({ id, mine: turn }) => ({ tenantId: seed.tenantId, runId: id, stepIndex: 1, planVersion: 1, companyId: seed.companyId,
      actionHash: "0".repeat(64), ownerId: owner, memberships, position: turn ? 1 : 0, challenge: randomUUID() })) });
    const { body: page } = await http(second, "");
    expect(page.items).toHaveLength(100);
    expect(page.more).toBe(true);
    expect(page.items.map((i: { myTurn: boolean }) => i.myTurn).indexOf(true)).toBe(0);
    expect(page.items.some((i: { runId: string }) => i.runId === many[100].id)).toBe(true);
    await db.run.deleteMany({ where: { tenantId: seed.tenantId, id: { in: many.map(m => m.id) } } });
    delete process.env.ORDERED_REVIEW_GATE;
    for (const path of ["", `/${runId}/view`]) expect((await http(second, path)).status).toBe(404);
  }, 90_000);
});
