/** OTO-02 (APPROVALS_WAIT): the hourly cron with cards that wait. Real PostgreSQL; the queue and the pushes are spies. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const push = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: push, notifyUser: push }));

const HOUR = 60 * 60_000;
const STEP = { name: "Publish", agentRole: "writer", order: 0, config: { needsApproval: true } };

(hasTestDb ? describe : describe.skip)("the cron and the cards that wait (real Postgres)", () => {
  let db: PrismaClient, seed: Seed, other: Seed;
  const row = (id: string) => db.approval.findUniqueOrThrow({ where: { id }, include: { run: { select: { status: true } } } });
  const old = () => ({ createdAt: new Date(Date.now() - 9 * 24 * HOUR), expiresAt: new Date(Date.now() - 8 * 24 * HOUR) });
  const card = async (data: Record<string, unknown> = {}, status: Parameters<typeof seedRun>[2] = "WAITING_APPROVAL", s = seed) => {
    const runId = await seedRun(db, s, status);
    return db.approval.create({ data: { tenantId: s.tenantId, runId, type: "SPEND", status: "PENDING", description: "Send the note", ...data } as never });
  };
  const beside = (runId: string, data: Record<string, unknown> = {}) => db.approval.create({
    data: { tenantId: seed.tenantId, runId, type: "SPEND", status: "PENDING", description: "And this", openEnded: true, ...data } as never });
  const connection = () => db.externalConnection.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, platform: "N8N", label: "Flow",
    baseUrl: "https://flow.example.invalid", encryptedCredentials: randomUUID() } });
  const ask = (connectionId: string, expiresAt: Date | null, openEnded = true) => card({ type: "OUTSIDE_ASK", expiresAt, openEnded, nonce: randomUUID(), actionHash: randomUUID(),
    metadata: { outsideAsk: { connectionId, request: randomUUID(), program: "Flow", platform: "N8N", text: "May I?", textHash: "x" } } });
  const cron = async () => (await import("../../modules/approval/expiry-cron")).runApprovalExpiry([seed.tenantId, other.tenantId]);
  const shown = async (id: string) => {
    const { presentApprovals } = await import("../../modules/approval/present");
    const { APPROVAL_LIST_SELECT } = await import("../../modules/approval/list-select");
    const { runWithTenant } = await import("../../lib/tenant-context");
    return runWithTenant(seed.tenantId, async () => (await presentApprovals([await db.approval.findUniqueOrThrow({ where: { id }, select: APPROVAL_LIST_SELECT })], { tenantId: seed.tenantId, userId: "x" }))[0]);
  };

  beforeAll(async () => {
    db = makeClient();
    seed = await seedTenant(db, "waitsweep");
    other = await seedTenant(db, "waitsweep2");
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [STEP] as never } });
  });
  beforeEach(() => { vi.stubEnv("APPROVALS_WAIT", "true"); push.mockClear(); });
  afterEach(() => { vi.unstubAllEnvs(); });
  afterAll(async () => { await dropTenants(db, [seed.tenantId, other.tenantId]); await db.$disconnect(); });

  it("age closes nothing: old cards lose their end, a second round changes nothing, a site question keeps its own", async () => {
    const tool = await card(old()), question = await card({ type: "INPUT", ...old() });
    const step = await card({ metadata: { gate: "step", stepIndex: 0, stepName: STEP.name }, actionHash: randomUUID(), nonce: randomUUID(), ...old() });
    const phone = await card({ openEnded: true, expiresAt: new Date(Date.now() - HOUR) }); // a signing time that is over
    const site = await card({ type: "INPUT", metadata: { scopedPermissionQuestion: {} }, ...old() });
    await cron();
    for (const a of [tool, question, step]) expect(await row(a.id)).toMatchObject({ status: "PENDING", openEnded: true, expiresAt: null, run: { status: "WAITING_APPROVAL" } });
    expect(await row(phone.id)).toMatchObject({ status: "PENDING", run: { status: "WAITING_APPROVAL" } });
    expect(await row(site.id)).toMatchObject({ status: "REJECTED", openEnded: false, run: { status: "WAITING_APPROVAL" } });
    const waits = () => db.activityLog.count({ where: { tenantId: seed.tenantId, action: "approval.waits" } });
    const before = await waits();
    await cron();
    expect(await waits()).toBe(before);
    expect((await row(tool.id)).status).toBe("PENDING");
    expect(push).not.toHaveBeenCalled();
  });

  it("what is gone is closed with its reason; a run that waited for it ends, and what else it asked", async () => {
    const over = await card({ openEnded: true }, "FAILED");
    const step = await card({ openEnded: true, metadata: { gate: "step", stepIndex: 0, stepName: "Another" } });
    const second = await beside(step.runId);
    const offer = await card({ type: "HANDOFF", openEnded: true, metadata: { handoffId: randomUUID() } });
    const control = await card({ type: "EXTERNAL_CONTROL", metadata: { connectionId: randomUUID(), action: "TRIGGER", targetId: "t" } }); // never marked
    const paused = await card({ type: "EXTERNAL_CONTROL", openEnded: true, metadata: { connectionId: randomUUID(), action: "TRIGGER", targetId: "t" } }, "PAUSED");
    const away = await card({ openEnded: true }, "WAITING_APPROVAL", other);
    await db.company.update({ where: { id: other.companyId }, data: { status: "ARCHIVED" } });
    await cron();
    for (const [a, gone, run] of [[over, "run_over", "FAILED"], [step, "step_gone", "CANCELLED"], [offer, "takeover_gone", "WAITING_APPROVAL"],
      [control, "connection_gone", "CANCELLED"], [paused, "connection_gone", "PAUSED"], [away, "workspace_gone", "CANCELLED"]] as const) {
      expect(await row(a.id), gone).toMatchObject({ status: "REJECTED", decidedBy: null, decidedAt: expect.any(Date), metadata: { closedBy: "system:gone", gone }, run: { status: run } });
    }
    expect((await row(second.id)).status).toBe("REJECTED");
    expect(await shown(step.id)).toMatchObject({ status: "REJECTED", gone: "step_gone" });
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: step.id, action: "approval.gone" } })).toBe(1);
    expect(push).not.toHaveBeenCalled();
  });

  it("a computer question whose owner cannot answer it any more is closed with that reason; one whose owner is here waits", async () => {
    const person = async (role: "ADMIN" | "MEMBER", member: boolean) => {
      const id = randomUUID();
      await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, passwordHash: "x", role } });
      if (member) await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: "MEMBER" } });
      return id;
    };
    const about = (userId: string) => card({ type: "INPUT", openEnded: true, metadata: { toolName: "computer_action", question: "Go on?", computerQuestion: { tenantId: seed.tenantId, userId, step: "Write" } } });
    const here = await about(await person("ADMIN", true)), left = await about(await person("ADMIN", false)), noRight = await about(await person("MEMBER", true));
    const plain = await card({ type: "INPUT", openEnded: true, metadata: { question: "Which colour?" } });
    await cron();
    for (const a of [here, plain]) expect(await row(a.id)).toMatchObject({ status: "PENDING", run: { status: "WAITING_APPROVAL" } });
    for (const a of [left, noRight]) expect(await row(a.id)).toMatchObject({ status: "REJECTED", decidedBy: null, metadata: { closedBy: "system:gone", gone: "owner_gone" }, run: { status: "CANCELLED" } });
    expect(await shown(left.id)).toMatchObject({ gone: "owner_gone" });
  });

  it("a paused run whose owner left ends as well: its step waits for that one person; with its owner here it stays paused", async () => {
    const person = async (member: boolean) => {
      const id = randomUUID();
      await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, passwordHash: "x", role: "ADMIN" } });
      if (member) await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id, role: "MEMBER" } });
      return id;
    };
    const about = async (userId: string) => {
      const a = await card({ type: "INPUT", openEnded: true, metadata: { toolName: "computer_action", question: "Go on?", computerQuestion: { tenantId: seed.tenantId, userId, step: "Write" } } }, "PAUSED");
      await db.run.update({ where: { id: a.runId }, data: { ownerUserId: userId } });
      return a;
    };
    const left = await about(await person(false)), here = await about(await person(true));
    const second = await beside(left.runId);
    await cron();
    expect(await row(left.id)).toMatchObject({ status: "REJECTED", metadata: { closedBy: "system:gone", gone: "owner_gone" }, run: { status: "CANCELLED" } });
    expect((await row(second.id)).status).toBe("REJECTED");
    expect(await db.run.findUniqueOrThrow({ where: { id: left.runId } })).toMatchObject({ completedAt: expect.any(Date) });
    expect(await db.activityLog.findFirstOrThrow({ where: { resourceId: left.id, action: "approval.gone" } })).toMatchObject({ details: { reason: "owner_gone", runCancelled: true } });
    expect(await row(here.id)).toMatchObject({ status: "PENDING", run: { status: "PAUSED" } });
  });

  it("an outside program: its own time ends it, without one it waits, without its connection it is closed", async () => {
    const { id } = await connection();
    const lapsed = await ask(id, new Date(Date.now() - HOUR)), before = await ask(id, new Date(Date.now() - HOUR), false);
    const later = await ask(id, new Date(Date.now() + HOUR)), open = await ask(id, null), left = await ask(randomUUID(), null);
    await cron();
    for (const a of [lapsed, before]) expect(await row(a.id)).toMatchObject({ status: "REJECTED", metadata: { closedBy: "system:expiry" }, run: { status: "CANCELLED" } });
    expect(await shown(lapsed.id)).toMatchObject({ gone: "program_deadline" });
    expect(await row(later.id)).toMatchObject({ status: "PENDING", expiresAt: later.expiresAt });
    expect(await row(open.id)).toMatchObject({ status: "PENDING", expiresAt: null });
    expect(await row(left.id)).toMatchObject({ status: "REJECTED", metadata: { gone: "connection_gone" } });
  });

  it("a yes at the same instant as the sweep: one of the two, never both", async () => {
    const { sweepWaitingCards } = await import("../../modules/approval/gone-sweep");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    for (let i = 0; i < 5; i++) {
      const a = await card({ openEnded: true, metadata: { gate: "step", stepIndex: 0, stepName: "Another" } });
      const [, yes] = await Promise.all([runWithoutTenant("test", () => sweepWaitingCards([seed.tenantId])),
        db.approval.updateMany({ where: { id: a.id, status: "PENDING" }, data: { status: "APPROVED", decidedAt: new Date() } })]);
      expect((await row(a.id)).status).toBe(yes.count ? "APPROVED" : "REJECTED");
    }
  });

  it("a run whose signed order is not sent yet is left alone until it is", async () => {
    const control = { type: "EXTERNAL_CONTROL", metadata: { connectionId: randomUUID(), action: "TRIGGER", targetId: "t" } };
    const signed = await card({ ...control, status: "APPROVED", decidedAt: new Date(), openEnded: true });
    const gone = await beside(signed.runId, control);
    const mark = await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "x", action: "approval.approved", resource: "approval", resourceId: signed.id,
      details: { runId: signed.runId, channel: "phone", resume: "open" } } });
    await cron();
    expect(await row(gone.id)).toMatchObject({ status: "PENDING", run: { status: "WAITING_APPROVAL" } });
    await db.activityLog.update({ where: { id: mark.id }, data: { details: { runId: signed.runId, channel: "phone", resume: "not_started" } } });
    await cron();
    expect(await row(gone.id)).toMatchObject({ status: "REJECTED", metadata: { gone: "connection_gone" }, run: { status: "CANCELLED" } });
  });

  it("the switch off again: the old rule closes marked cards too", async () => {
    vi.stubEnv("APPROVALS_WAIT", "false");
    const a = await card({ openEnded: true, createdAt: old().createdAt }), fresh = await card({ openEnded: true });
    await cron();
    expect(await row(a.id)).toMatchObject({ status: "REJECTED", metadata: { closedBy: "system:expiry" }, run: { status: "CANCELLED" } });
    expect((await row(fresh.id)).status).toBe("PENDING");
  });
});
