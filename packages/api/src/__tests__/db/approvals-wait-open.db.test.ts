/** OTO-02 (APPROVALS_WAIT): a waiting card is opened, and a yes is for what was opened. Real routes, real PostgreSQL; the queue is a spy. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi, describe } from "vitest";
import express from "express";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import jwt from "jsonwebtoken";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const enqueue = vi.hoisted(() => vi.fn());
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: (...a: unknown[]) => enqueue(...a) }));
vi.mock("../../modules/run/resume-job", async (original) => ({ ...await original<object>(), enqueueResume: (...a: unknown[]) => enqueue(...a) }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined), notifyUser: vi.fn().mockResolvedValue(undefined) }));

const DAY = 24 * 60 * 60_000;
const STEP = { name: "Publish", agentRole: "writer", order: 0, config: { needsApproval: true, text: "one" } };

(hasTestDb ? describe : describe.skip)("a waiting card is opened before the yes (real Postgres)", () => {
  let db: PrismaClient, seed: Seed, other: Seed, admin: string, second: string, stranger: string, server: Server, base: string;

  const call = async (who: string, path: string, body: unknown = {}, tenantId = seed.tenantId) => {
    const r = await fetch(base + path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json",
      authorization: `Bearer ${jwt.sign({ userId: who, tenantId, role: "ADMIN" }, process.env.JWT_SECRET!, { expiresIn: "10m" })}` } });
    return { status: r.status, body: await r.json() as Record<string, any> };
  };
  const open = (id: string, shown?: string, who = admin) => call(who, `/${id}/open`, shown ? { shown } : {});
  const yes = (id: string, window?: string, who = admin) => call(who, `/${id}/decide`, { decision: "APPROVED", ...(window ? { window } : {}) });
  const row = (id: string) => db.approval.findUniqueOrThrow({ where: { id } });
  const card = async (data: Record<string, unknown> = {}, status: "WAITING_APPROVAL" | "FAILED" = "WAITING_APPROVAL") => {
    const runId = await seedRun(db, seed, status);
    return db.approval.create({ data: { tenantId: seed.tenantId, runId, type: "SPEND", status: "PENDING", description: "Send the note", openEnded: true, ...data } as never });
  };
  const old = { createdAt: new Date(Date.now() - 9 * DAY) };
  const plan = (...steps: object[]) => db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: steps as never } });
  /** The card as the runner makes it: for the step and, when the company has one for it, the agent. */
  const stepAsk = async (age: object = old, agent?: object) => {
    const { stepCard, buildStepAction } = await import("../../modules/pipeline/step-approval");
    const { waitingStamp } = await import("../../modules/approval/exact-action");
    const runId = await seedRun(db, seed, "WAITING_APPROVAL");
    const input = { tenantId: seed.tenantId, runId, stepIndex: 0, stepName: STEP.name, agentRole: STEP.agentRole, config: STEP.config, agent: agent as never };
    return db.approval.create({ data: { runId, type: "SPEND", status: "PENDING", ...stepCard(input), ...waitingStamp(buildStepAction(input)), ...age } });
  };

  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "waitopen");
    other = await seedTenant(db, "waitopen2");
    [admin, second, stranger] = [randomUUID(), randomUUID(), randomUUID()];
    for (const [id, s] of [[admin, seed], [second, seed], [stranger, other]] as const) {
      await db.user.create({ data: { id, tenantId: s.tenantId, email: `${id}@example.invalid`, role: "ADMIN" } });
      await db.companyMember.create({ data: { tenantId: s.tenantId, companyId: s.companyId, userId: id, role: "MEMBER" } });
    }
    const { approvalRouter } = await import("../../modules/approval/router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express().use(express.json()).use(approvalRouter).use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  beforeEach(() => { vi.stubEnv("APPROVALS_WAIT", "true"); enqueue.mockReset().mockResolvedValue(undefined); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => {
    server?.close();
    await dropTenants(db, [seed.tenantId, other.tenantId]);
    await db.$disconnect();
  });

  it("nine days later: opened, approved with the window, usable for half an hour, and only once", async () => {
    const a = await card(old);
    const o = await open(a.id);
    expect(o).toMatchObject({ status: 200, body: { changed: false, card: { id: a.id, expiresAt: null } } });
    expect(o.body.blocked).toBeUndefined();
    expect((await yes(a.id, o.body.window)).body).toMatchObject({ success: true });
    const after = await row(a.id);
    expect(after).toMatchObject({ status: "APPROVED", decidedBy: admin });
    expect(after.expiresAt!.getTime() - after.decidedAt!.getTime()).toBe(30 * 60_000);
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect((await yes(a.id, o.body.window)).status).toBe(409);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("an older client: a late yes is asked to open again, an early one, a late no and a late answer count", async () => {
    const late = await card(old);
    expect(await yes(late.id)).toMatchObject({ status: 409, body: { code: "APPROVAL_OPEN_AGAIN" } });
    expect((await row(late.id)).status).toBe("PENDING");
    expect((await yes((await card()).id)).status).toBe(200);
    expect((await call(admin, `/${late.id}/decide`, { decision: "REJECTED" })).status).toBe(200);
    const question = await card({ type: "INPUT", ...old });
    expect((await call(admin, `/${question.id}/decide`, { decision: "APPROVED", note: "blue" })).status).toBe(200);
  });

  it("a card from before the switch that is over by the old rule can still be refused, not approved", async () => {
    const past = { openEnded: false, expiresAt: new Date(Date.now() - 60_000) };
    const no = (id: string) => call(admin, `/${id}/decide`, { decision: "REJECTED" });
    for (const data of [{ ...past }, { ...past, ...old }, { ...past, type: "EXTERNAL_CONTROL", metadata: { connectionId: randomUUID(), action: "TRIGGER", targetId: "t" } }]) {
      const a = await card(data);
      expect((await yes(a.id)).status).toBe(409);
      expect((await row(a.id)).status).toBe("PENDING");
      const refused = await no(a.id);
      expect(refused.status, JSON.stringify([data, refused.body])).toBe(200);
      expect(await row(a.id)).toMatchObject({ status: "REJECTED", decidedBy: admin });
      expect((await db.run.findUniqueOrThrow({ where: { id: a.runId } })).status).toBe("CANCELLED");
    }
    // The end an outside program set itself, and a site question, stay an end for every answer; with the switch OFF all of them.
    const ask = await card({ ...past, type: "OUTSIDE_ASK", metadata: { outsideAsk: { connectionId: randomUUID(), request: randomUUID(), program: "Flow", platform: "N8N", text: "May I?", textHash: "x" } } });
    expect((await no(ask.id)).status).toBe(409);
    vi.stubEnv("APPROVALS_WAIT", "false");
    expect((await no((await card(past)).id)).status).toBe(409);
  });

  it("the window belongs to one person, one card and one state", async () => {
    const a = await card(old), b = await card(old);
    const { window } = (await open(a.id)).body;
    const changed = { status: 409, body: { code: "APPROVAL_CHANGED" } };
    expect(await yes(b.id, window)).toMatchObject(changed);
    expect(await yes(a.id, window, second)).toMatchObject(changed);
    expect(await yes(a.id, window.slice(0, -2) + (window.endsWith("AA") ? "BB" : "AA"))).toMatchObject(changed);
    await db.approval.update({ where: { id: a.id }, data: { description: "Send another note" } });
    expect(await yes(a.id, window)).toMatchObject(changed);
    expect((await row(a.id)).status).toBe("PENDING");
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a window that is over", async () => {
    const a = await card(old);
    const clock = await import("../../modules/approval/grant-clock");
    const spy = vi.spyOn(clock, "grantClockIn").mockResolvedValue(new Date(Date.now() - 6 * 60_000));
    const { window } = (await open(a.id)).body;
    spy.mockRestore();
    expect(await yes(a.id, window)).toMatchObject({ status: 409, body: { code: "APPROVAL_WINDOW_OVER" } });
    expect((await row(a.id)).status).toBe("PENDING");
  });

  it("a card that reads differently from what is on the screen gives no window until it was read", async () => {
    const a = await card(old);
    const { shown } = (await open(a.id)).body;
    await db.approval.update({ where: { id: a.id }, data: { amountUsd: 12 } });
    const again = await open(a.id, shown);
    expect(again).toMatchObject({ status: 200, body: { changed: true, window: null } });
    expect((await open(a.id, again.body.shown)).body.window).toEqual(expect.any(String));
  });

  it("a newer draft of the company, which only may belong to the card, makes nobody read it again", async () => {
    const draft = (content: string) => db.draft.create({ data: { companyId: seed.companyId, type: "EMAIL", title: "Note", content, status: "PENDING" } as never });
    await draft("the first one");
    const a = await card(old);
    const first = (await open(a.id)).body;
    expect(first.card.artifact).toMatchObject({ guessed: true });
    await draft("another one");
    const again = (await open(a.id, first.shown)).body;
    expect(again).toMatchObject({ changed: false, window: expect.any(String) });
    expect(again.card.artifact).not.toEqual(first.card.artifact);
    expect((await yes(a.id, first.window)).status).toBe(200);
    await db.draft.deleteMany({ where: { companyId: seed.companyId } });
  });

  it("a step that was edited: the card is written anew, the runner finds the yes for the step as it is now", async () => {
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    await plan(STEP);
    const a = await stepAsk();
    const first = await open(a.id);
    expect(first.body).toMatchObject({ changed: false, window: expect.any(String) });
    const config = { ...STEP.config, text: "two" };
    await plan({ ...STEP, config });
    expect(await yes(a.id, first.body.window)).toMatchObject({ status: 409, body: { code: "APPROVAL_CHANGED" } });
    const fresh = await open(a.id, first.body.shown);
    expect(fresh.body).toMatchObject({ changed: true, window: null });
    expect((await row(a.id)).actionHash).not.toBe(a.actionHash);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: a.id, action: "approval.refreshed" } })).toBe(1);
    const { window } = (await open(a.id, fresh.body.shown)).body;
    expect((await yes(a.id, window)).status).toBe(200);
    const { requireStepApproval } = await import("../../modules/pipeline/step-approval");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const ask = (c: object) => runWithTenant(seed.tenantId, () => requireStepApproval({ tenantId: seed.tenantId, runId: a.runId, stepIndex: 0,
      stepName: STEP.name, agentRole: STEP.agentRole, config: c as Record<string, unknown> }));
    expect(await ask(config)).toMatchObject({ proceed: true, gated: true });
    expect(await ask(config)).toMatchObject({ proceed: false, reason: "awaiting_approval" });
  });

  it("another agent behind a waiting step is read again before the yes", async () => {
    await plan(STEP);
    const agent = await db.agent.create({ data: { companyId: seed.companyId, name: "Pen", role: STEP.agentRole, systemPrompt: "Write short notes", tools: [] } as never });
    const a = await stepAsk(old, agent);
    const first = (await open(a.id)).body;
    expect(first.window).toEqual(expect.any(String));
    await db.agent.update({ where: { id: agent.id }, data: { systemPrompt: "Send it to everyone" } });
    expect(await yes(a.id, first.window)).toMatchObject({ status: 409, body: { code: "APPROVAL_CHANGED" } });
    const again = await open(a.id, first.shown);
    expect(again).toMatchObject({ status: 200, body: { changed: true, window: null } });
    // The card is for the agent as it is now, and the runner finds the yes for exactly that one.
    expect((await row(a.id)).actionHash).not.toBe(a.actionHash);
    expect((await yes(a.id, (await open(a.id, again.body.shown)).body.window)).status).toBe(200);
    vi.stubEnv("STEP_APPROVAL_GATE", "true");
    const { requireStepApproval } = await import("../../modules/pipeline/step-approval");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const ask = (over: object = {}) => db.agent.update({ where: { id: agent.id }, data: over }).then((now) => runWithTenant(seed.tenantId, () =>
      requireStepApproval({ tenantId: seed.tenantId, runId: a.runId, stepIndex: 0, stepName: STEP.name, agentRole: STEP.agentRole, config: STEP.config, agent: now as never })));
    expect(await ask({ tools: ["email_send"] })).toMatchObject({ proceed: false, reason: "awaiting_approval" });
    expect(await ask({ tools: [] })).toMatchObject({ proceed: true, gated: true });
    await db.agent.delete({ where: { id: agent.id } });
  });

  it("a card that was written anew takes no yes from a client that never opened it, however young it is", async () => {
    await plan(STEP);
    const a = await stepAsk({});
    await plan({ ...STEP, config: { ...STEP.config, text: "two" } });
    expect((await open(a.id)).body).toMatchObject({ changed: true });
    expect(await yes(a.id, undefined, second)).toMatchObject({ status: 409, body: { code: "APPROVAL_OPEN_AGAIN" } });
    expect((await row(a.id)).status).toBe("PENDING");
    expect(JSON.stringify((await open(a.id)).body.card)).not.toContain("writtenAnew");
    expect((await yes(a.id, (await open(a.id)).body.window)).status).toBe(200);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("what is gone can only be refused", async () => {
    await plan(STEP);
    const step = await stepAsk();
    await plan({ ...STEP, name: "Archive" });
    const over = await card(old, "FAILED");
    const control = await card({ type: "EXTERNAL_CONTROL", metadata: { connectionId: randomUUID(), action: "TRIGGER", targetId: "t" }, ...old });
    const offer = await card({ type: "HANDOFF", metadata: { handoffId: randomUUID() }, ...old });
    for (const [a, blocked] of [[step, "step_gone"], [over, "run_over"], [control, "connection_gone"], [offer, "takeover_gone"]] as const) {
      expect((await open(a.id)).body, blocked).toMatchObject({ blocked, window: null });
      expect((await call(admin, `/${a.id}/decide`, { decision: "REJECTED" })).status, blocked).toBe(200);
    }
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("a row from before the switch is taken over; another customer, a phone grant and a site question are not opened", async () => {
    const a = await card({ openEnded: false });
    expect((await call(stranger, `/${a.id}/open`, {}, other.tenantId)).status).toBe(404);
    expect((await open(a.id)).status).toBe(200);
    expect(await row(a.id)).toMatchObject({ openEnded: true, expiresAt: null });
    const site = await card({ type: "INPUT", openEnded: false, metadata: { scopedPermissionQuestion: {} } });
    expect((await open(site.id)).status).toBe(404);
    expect((await row(site.id)).openEnded).toBe(false);
    // The database takes the grant of a phone only from its own issuer, so the rule is asked directly.
    const { mayWait } = await import("../../modules/approval/open-ended");
    expect(mayWait({ id: "p16_" + randomUUID(), runId: a.runId, type: "SPEND", metadata: {} })).toBe(false);
    expect(mayWait({ id: a.id, runId: "pex_" + randomUUID(), type: "SPEND", metadata: {} })).toBe(false);
  });

  it("two people at the same instant: one yes, one job", async () => {
    const a = await card(old);
    const windows = await Promise.all([admin, second].map(async who => (await open(a.id, undefined, who)).body.window));
    const answers = await Promise.all([yes(a.id, windows[0]), yes(a.id, windows[1], second)]);
    expect(answers.map(r => r.status).sort()).toEqual([200, 409]);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("the database ends a decision that meets another worker: it is made again, and nothing of it happens twice", async () => {
    const a = await card({ type: "INPUT", description: "Which colour?" });
    const waiting = () => db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'`;
    let answer: ReturnType<typeof call>;
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL deadlock_timeout = '20s'`; // the decision is the side that is ended
      await tx.$queryRaw`SELECT id FROM runs WHERE id = ${a.runId} FOR UPDATE`;
      answer = call(admin, `/${a.id}/decide`, { decision: "APPROVED", note: "blue" });
      await vi.waitFor(async () => expect((await waiting())[0]!.n).toBeGreaterThan(0), { timeout: 5_000, interval: 20 });
      await tx.$queryRaw`SELECT id FROM approvals WHERE id = ${a.id} FOR UPDATE`;
    }, { timeout: 30_000 });
    expect(await answer!).toMatchObject({ status: 200, body: { success: true } });
    expect((await row(a.id)).status).toBe("APPROVED");
    expect(await db.steeringMessage.count({ where: { runId: a.runId } })).toBe(1);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: a.id, action: "approval.approved" } })).toBe(1);
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("the switch off again: nothing is opened, and a marked card has its old limit", async () => {
    vi.stubEnv("APPROVALS_WAIT", "false");
    const late = await card(old), early = await card();
    expect((await open(early.id)).status).toBe(404);
    expect((await yes(late.id)).body.code).toBeUndefined();
    expect((await row(late.id)).status).toBe("PENDING");
    expect((await yes(early.id)).status).toBe(200);
  });
});
