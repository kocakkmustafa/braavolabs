import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";
import { runWithTenant } from "../../lib/tenant-context";

bindEnvToTestDb();

(hasTestDb ? describe : describe.skip)("GOZ-05 durable owner alerts", () => {
  let db: ReturnType<typeof makeClient>;
  let a: Seed, b: Seed, owner: string, token: string;
  let alerts: typeof import("../../modules/inbox/job-alert");
  const post = vi.fn();
  const queue = () => runWithTenant(a.tenantId, () => alerts.queueAlerts(a.tenantId));
  const drain = () => runWithTenant(a.tenantId, () => alerts.drainAlerts(a.tenantId));
  const rows = () => db.jobAlert.findMany({ where: { tenantId: a.tenantId } });
  const ticket = () => Response.json({ data: [{ status: "ok", id: "fake" }] });
  async function job(status: "FAILED" | "RUNNING" | "PAUSED" = "FAILED") {
    const id = await seedRun(db, a, status);
    await db.run.update({ where: { id }, data: { ownerUserId: owner } });
    return id;
  }

  beforeEach(async () => {
    post.mockReset().mockImplementation(ticket);
    vi.stubGlobal("fetch", post);
    db = makeClient();
    a = await seedTenant(db, "alerts");
    b = await seedTenant(db, "foreign");
    alerts = await import("../../modules/inbox/job-alert");
    const push = await import("../../lib/pushOwnership");
    owner = randomUUID();
    token = "ExponentPushToken[" + randomUUID() + "]";
    const { tenantId, companyId } = a;
    await db.user.create({ data: { tenantId, id: owner, email: owner + "@probe.invalid",
      notificationPref: { create: { runs: true } } } });
    await db.companyMember.create({ data: { tenantId, userId: owner, companyId } });
    const actor = { userId: owner, tenantId, pushSessionId: randomUUID() };
    await runWithTenant(tenantId, async () => {
      await push.createPushSession(actor, actor.pushSessionId, new Date(Date.now() + 120_000));
      await push.registerPushDevice(actor, { token, platform: "ios", revision: 1, locale: "en" });
    });
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
  });

  it("deduplicates concurrent scans, claims and replay and measures ticket acceptance", async () => {
    const id = await job();
    await Promise.all([queue(), queue()]);
    await Promise.all([drain(), drain()]);
    await queue();
    await drain();
    expect(post).toHaveBeenCalledTimes(1);
    expect(JSON.parse(post.mock.calls[0]![1].body)).toMatchObject([{ to: token, data: { v: 1, kind: "run", id } }]);
    expect(await rows()).toMatchObject([{ attempts: 1, outcome: "accepted", dueAt: null }]);
    const audit = await db.activityLog.findFirstOrThrow({ where: { tenantId: a.tenantId, action: "job.alert" } });
    expect(audit.details).toMatchObject({ outcome: "accepted", delayMs: expect.any(Number) });
  });

  it("retries ambiguous tickets and reclaims a crashed worker only after lease expiry", async () => {
    await job("PAUSED");
    post.mockImplementationOnce(() => Response.json({ data: [{ status: "ok" }] }));
    await queue();
    await drain();
    expect(await rows()).toMatchObject([{ outcome: "retry", attempts: 1 }]);
    const where = { tenantId: a.tenantId };
    await db.jobAlert.updateMany({ where, data: { outcome: "sending", attempts: 2 } });
    await drain();
    expect(post).toHaveBeenCalledTimes(1);
    await db.jobAlert.updateMany({ where, data: { dueAt: new Date(0) } });
    await drain();
    expect(await rows()).toMatchObject([{ outcome: "accepted", attempts: 3 }]);
  });

  it("excludes unowned, old and fresh jobs, discards recovered stale heartbeats", async () => {
    await seedRun(db, a, "FAILED");
    await job("RUNNING");
    const old = await job();
    await db.run.update({ where: { id: old }, data: { updatedAt: new Date(0) } });
    const id = await job("RUNNING");
    await db.run.update({ where: { id }, data: { heartbeatAt: new Date(0) } });
    await queue();
    expect(await rows()).toMatchObject([{ runId: id }]);
    await db.run.update({ where: { id }, data: { heartbeatAt: new Date() } });
    await drain();
    expect(post).not.toHaveBeenCalled();
    expect(await rows()).toMatchObject([{ outcome: "obsolete" }]);
  });

  it.each(["owner", "member", "preference"])("rechecks %s and blocks foreign drains", async change => {
    const id = await job();
    await queue();
    await runWithTenant(b.tenantId, () => alerts.drainAlerts(b.tenantId));
    expect(await rows()).toMatchObject([{ attempts: 0 }]);
    if (change === "owner") await db.run.update({ where: { id }, data: { ownerUserId: randomUUID() } });
    if (change === "member") await db.companyMember.deleteMany({ where: { tenantId: a.tenantId } });
    if (change === "preference") await db.notificationPref.update({ where: { userId: owner }, data: { runs: false } });
    await drain();
    expect(post).not.toHaveBeenCalled();
    expect(await rows()).toMatchObject([{ outcome: "obsolete" }]);
  });
});
