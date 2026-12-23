import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";

bindEnvToTestDb();
afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

// MOB-14: the sweep that says an automation went silent, on real Postgres (as aicos_app with
// TEST_RUNTIME_DATABASE_URL). Synthetic rows; no provider and no push service is reached.
it.skipIf(!hasTestDb)("MOB-14: one silence is said once, to the people who may see the connection", async () => {
  vi.stubEnv("EXTERNAL_HEALTH_LATE_AFTER_SEC", "3600");
  const fetchSpy = vi.fn(async () => { throw new Error("No traffic"); });
  vi.stubGlobal("fetch", fetchSpy);
  const { sweepHealthAlerts, HEALTH_ALERT_ACTION } = await import("../../modules/external/health-alert");
  const db = makeClient();
  const tenants: string[] = [];
  try {
    const seed = await seedTenant(db, "mob14");
    const other = await seedTenant(db, "mob14-other");
    tenants.push(seed.tenantId, other.tenantId);
    const user = async (tenantId: string) => {
      const id = randomUUID();
      await db.user.create({ data: { id, tenantId, role: "MEMBER", email: `${id}@example.invalid` } });
      return id;
    };
    const [member, colleague, stranger] = [await user(seed.tenantId), await user(seed.tenantId), await user(other.tenantId)];
    const company = await db.company.create({
      data: { id: randomUUID(), tenantId: seed.tenantId, name: "Own", slug: "own-" + seed.tenantId.slice(0, 8), status: "ACTIVE" },
    });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: company.id, userId: member } });
    const at = (sec: number) => new Date(Date.now() - sec * 1000);
    const connect = async (more: Record<string, unknown> = {}) => (await db.externalConnection.create({ data: {
      tenantId: seed.tenantId, platform: "N8N", label: "private label", baseUrl: "https://n8n.example.com",
      encryptedCredentials: "synthetic", status: "ACTIVE", lastPolledAt: at(10), createdAt: at(90_000), ...more,
    } })).id;
    const run = (connectionId: string, externalId: string, sec: number, status = "COMPLETED", flow?: string) => db.externalRun.create({ data: {
      connectionId, externalId, status, startedAt: at(sec + 10), finishedAt: at(sec), finishedObservedAt: at(sec), raw: flow ? { workflowId: flow } : {},
    } });

    const late = await connect();
    await run(late, "old", 7200);
    await run(late, "failed", 60, "FAILED");
    const never = await connect({ companyId: company.id });
    const healthy = await connect();
    await run(healthy, "new", 60);
    const fresh = await connect({ createdAt: at(60) }); // connected a minute ago: no success yet is normal
    const paused = await connect({ enabled: false });
    await run(paused, "old", 7200);
    const back = await connect({ lastPolledAt: at(1800) }); // on again after a pause, not looked at yet
    await run(back, "old", 10_000);

    // Paused from here on purpose; a refused pause of another one changes nothing for it.
    const control = (resourceId: string, action: string, ok: boolean, targetId = "flow-a", createdAt = new Date()) => db.activityLog.create({ data: {
      tenantId: seed.tenantId, actor: member, action, resource: "external_connection", resourceId, createdAt, details: { ok, targetId } } });
    const held = await connect();
    await run(held, "old", 7200, "COMPLETED", "flow-a");
    // Its last run was under way when the pause came and ended after it: still a pause on purpose.
    const under = await connect();
    await run(under, "last", 7200, "COMPLETED", "flow-a");
    await control(under, "external.control.pause", true, "flow-a", at(7205));
    // Every flow paused, with an old success from before flows were kept: nothing to say.
    const all = await connect();
    await run(all, "a", 7100, "COMPLETED", "flow-a");
    await run(all, "b", 7200, "COMPLETED", "flow-b");
    await run(all, "before", 80_000);
    await control(all, "external.control.pause", true, "flow-a");
    await control(all, "external.control.pause", true, "flow-b");
    // Two flows behind one connection: pausing one does not explain that the other stopped.
    const two = await connect();
    await run(two, "a", 7100, "COMPLETED", "flow-a");
    await run(two, "b", 7200, "COMPLETED", "flow-b");
    await control(two, "external.control.pause", true, "flow-a");
    await control(held, "external.control.pause", true);
    await control(late, "external.control.pause", false);
    const archive = await db.company.create({
      data: { id: randomUUID(), tenantId: seed.tenantId, name: "Old", slug: "old-" + seed.tenantId.slice(0, 8), status: "ARCHIVED" },
    });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: archive.id, userId: member } });
    await run(await connect({ companyId: archive.id }), "old", 7200);

    const sent: { userId: string; kind: string; payload: { body: string; title: string; data: unknown } }[] = [];
    const send = vi.fn(async (userId: string, kind: string, payload: any) => { sent.push({ userId, kind, payload }); });
    // The database may hold connections of other test files: only this test's people count.
    const mine = () => sent.filter(s => [member, colleague, stranger, seed.userId].includes(s.userId)).map(s => s.userId).sort();
    const everyone = (await db.user.findMany({ where: { tenantId: seed.tenantId }, select: { id: true } })).map(u => u.id);
    expect(everyone).toEqual(expect.arrayContaining([member, colleague]));

    // Two servers at the same moment: still one alert for each silence.
    await Promise.all([sweepHealthAlerts(send), sweepHealthAlerts(send)]);
    const ours = sent.filter(s => everyone.includes(s.userId));
    // The two workspace connections go to everyone, the company's one to its member only.
    expect(ours.map(s => s.userId).sort()).toEqual([...everyone, ...everyone, member].sort());
    expect(mine()).not.toContain(stranger);
    expect(ours.every(s => s.kind === "risk")).toBe(true);
    expect(ours[0]!.payload.data).toEqual({ kind: "risk", stopType: "automation_silent" });
    expect(JSON.stringify(ours)).not.toContain("private label");
    const logged = () => db.activityLog.findMany({
      where: { tenantId: seed.tenantId, action: HEALTH_ALERT_ACTION }, orderBy: { createdAt: "asc" }, select: { resourceId: true, details: true },
    });
    expect((await logged()).map(l => l.resourceId).sort()).toEqual([late, never, two].sort());
    expect((await logged()).find(l => l.resourceId === never)!.details).toMatchObject({ verdict: "NO_SUCCESS", lastSuccessAt: null });
    expect([healthy, fresh, paused, back, under, all]).not.toContain((await logged())[0]!.resourceId);

    sent.length = 0;
    await sweepHealthAlerts(send);
    expect(sent.filter(s => everyone.includes(s.userId))).toEqual([]);

    // It worked again and went silent again: that is a new silence.
    await run(late, "again", 5000);
    await sweepHealthAlerts(send);
    expect(sent.filter(s => everyone.includes(s.userId)).map(s => s.userId).sort()).toEqual([...everyone].sort());
    expect(await logged()).toHaveLength(4);

    // Resumed from here, and still no success: now the silence counts.
    sent.length = 0;
    await control(held, "external.control.resume", true);
    await sweepHealthAlerts(send);
    expect((await logged()).at(-1)!.resourceId).toBe(held);
    expect(await logged()).toHaveLength(5);
    expect(fetchSpy).not.toHaveBeenCalled();
  } finally {
    await dropTenants(db, tenants);
    await db.$disconnect();
  }
}, 60_000);

it("the sweep starts only with both switches ON", async () => {
  const { initHealthAlerts, stopHealthAlerts } = await import("../../modules/external/health-alert");
  const every = vi.spyOn(globalThis, "setInterval");
  try {
    for (const value of ["", "false", "1", "TRUE"]) { vi.stubEnv("EXTERNAL_AUTOMATION_HEALTH", value); initHealthAlerts(); }
    expect(every).not.toHaveBeenCalled();
    vi.stubEnv("EXTERNAL_AUTOMATION_HEALTH", "true");
    initHealthAlerts();
    expect(every).not.toHaveBeenCalled();
    vi.stubEnv("EXTERNAL_AUTOMATION_ALERTS", "true");
    initHealthAlerts();
    initHealthAlerts();
    expect(every).toHaveBeenCalledTimes(1);
  } finally { await stopHealthAlerts(); every.mockRestore(); }
});
