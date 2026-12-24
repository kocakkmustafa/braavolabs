/**
 * EK4-06, the whole path with HOSTED_USAGE_METER ON on a real Postgres: the real writers (run worker wrapper, notification
 * counter, daily sample), then GET /quotas over HTTP. As the schema owner and as aicos_app.
 */
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const burn = (ms: number) => { const from = process.cpuUsage(); while (process.cpuUsage(from).user < ms * 1000) Math.sqrt(Math.random()); };
type Person = Seed & { userId: string };

describe.skipIf(!hasTestDb)("EK4-06 measured use beside the quotas", () => {
  let db: PrismaClient; let a: Person; let b: Person; let server: Server; let base: string;
  const get = async (who: Pick<Person, "userId" | "tenantId">, role = "ADMIN") => {
    const r = await fetch(base + "/quotas", { headers: { authorization: `Bearer ${jwt.sign({ userId: who.userId, tenantId: who.tenantId, role }, process.env.JWT_SECRET!, { expiresIn: "5m" })}` } });
    return { status: r.status, cache: r.headers.get("cache-control"), body: await r.json().catch(() => null) as any };
  };
  const hosted = (body: any) => Object.fromEntries(body.comparison.hosted.map((h: any) => [h.resource, h.measured]));
  const media = (seed: Seed, sizeBytes: number) => db.mediaAsset.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, mime: "image/png", sizeBytes, bytes: Buffer.from("x") } });
  const hold = (payer: string, state: "open" | "settled" | "cancelled", extra: Record<string, unknown> = {}) => db.$transaction([
    db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"), // past and closed rows, which the triggers rightly refuse
    db.spendHold.create({ data: {
      tenantId: a.tenantId, callId: randomUUID(), binding: "b", companyId: a.companyId, projectId: a.pipelineId, agentId: "ag", runId: "r", stepId: "s",
      claimAt: new Date(), model: "m", keySource: "k", payer, maximum: 100n, state,
      ...(state === "open" ? {} : { closedAt: new Date() }), ...(state === "settled" ? { actual: 40n } : {}), ...extra } }),
  ]);

  beforeAll(async () => {
    db = makeClient();
    const person = async (label: string): Promise<Person> => {
      const seed = await seedTenant(db, label);
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId: seed.tenantId, role: "ADMIN", email: `${userId}@example.invalid` } });
      return { ...seed, userId };
    };
    a = await person("ek406a"); b = await person("ek406b");
    const { quotaRouter } = await import("../../modules/spend-cap/quota-router");
    const { errorHandler } = await import("../../middleware/error");
    const app = express();
    app.use("/quotas", quotaRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  beforeEach(() => { vi.stubEnv("HOSTED_USAGE_METER", "true"); vi.stubEnv("PROVIDER_SPEND_CAP", "false"); });
  afterAll(async () => {
    await new Promise(done => server ? server.close(done) : done(undefined));
    if (a && b) await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
    vi.unstubAllEnvs();
  });

  it("without the switch there is no route; without a row nothing was measured", async () => {
    vi.stubEnv("HOSTED_USAGE_METER", "false");
    expect((await get(a)).status).toBe(404);
    vi.stubEnv("HOSTED_USAGE_METER", "true");
    // The role is read from the database, not from the session.
    const member = await db.user.create({ data: { tenantId: a.tenantId, role: "MEMBER", email: `${randomUUID()}@example.invalid` } });
    expect((await get({ tenantId: a.tenantId, userId: member.id })).status).toBe(403);
    const { status, cache, body } = await get(a);
    expect({ status, cache }).toEqual({ status: 200, cache: "private, no-store" });
    expect(body).toMatchObject({ storedOn: null, comparison: { valid: true, routes: null, budgets: [], stops: [] } });
    expect(hosted(body)).toEqual({ cpuMicros: null, storedBytes: null, notificationAttempts: null });
    expect(body.comparison.hosted.every((h: any) => h.status === "not-measured" && h.quota === null)).toBe(true);
  });

  it("what the writers measured is read back, for its own tenant only", async () => {
    const { countNotificationAttempts, measureRunCpu, sampleStoredBytes, startCpuMeter } = await import("../../lib/hosted-usage");
    startCpuMeter(); // as the dedicated worker process does
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    await media(a, 700); await media(a, 300);
    const from = new Date().toISOString().slice(0, 10);
    // As in production: the worker and the sweep are system scoped.
    await runWithoutTenant("test", async () => {
      await Promise.all([1, 2].map(() => measureRunCpu(a.tenantId, async () => burn(5))));
      await countNotificationAttempts([a.userId, a.userId]);
      await countNotificationAttempts([a.userId]);
      await sampleStoredBytes();
    });
    const { body } = await get(a);
    expect(hosted(body)).toMatchObject({ storedBytes: 1000, notificationAttempts: 3 });
    expect(hosted(body).cpuMicros).toBeGreaterThanOrEqual(10_000);
    expect([from, new Date().toISOString().slice(0, 10)]).toContain(body.storedOn); // the test may run over midnight
    // The other tenant was sampled (nothing stored = a measured zero) and sees nothing of the rest.
    expect(hosted((await get(b)).body)).toEqual({ cpuMicros: null, storedBytes: 0, notificationAttempts: null });

    // A second worker on the same day keeps the first sample.
    await media(a, 5000);
    vi.resetModules();
    const again = await import("../../lib/hosted-usage");
    const scope = await import("../../lib/tenant-context");
    await scope.runWithoutTenant("test", () => again.sampleStoredBytes());
    expect(hosted((await get(a)).body).storedBytes).toBe(1000);
  });

  it("stored bytes are the latest day and never a sum; last month does not count", async () => {
    const now = new Date();
    const first = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const before = new Date(first.getTime() - 86_400_000);
    for (const metric of ["notification_attempts", "stored_bytes"]) await db.hostedUsage.create({ data: { tenantId: b.tenantId, metric, day: before, value: 50n } });
    const later = new Date(first.getTime() + 40 * 86_400_000);
    await db.hostedUsage.createMany({ data: [["stored_bytes", first, 10n], ["stored_bytes", later, 20n], ["notification_attempts", first, 1n], ["notification_attempts", later, 2n]]
      .map(([metric, day, value]) => ({ tenantId: b.tenantId, metric: metric as string, day: day as Date, value: value as bigint })), skipDuplicates: true });
    const { body } = await get(b);
    expect(hosted(body)).toMatchObject({ storedBytes: 20, notificationAttempts: 3 });
    expect(body.storedOn).toBe(later.toISOString().slice(0, 10));
  });

  it("with the spend store on, spend per payer and each company's own budget are compared", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    await db.company.update({ where: { id: a.companyId }, data: { config: { monthlyBudgetUsd: 1 } } });
    await db.company.create({ data: { tenantId: a.tenantId, name: "No budget", slug: `n-${a.tenantId.slice(0, 8)}`, status: "ACTIVE" } });
    const old = new Date(Date.now() - 40 * 86_400_000);
    await hold("tenant", "settled"); await hold("tenant", "open"); await hold("tenant", "cancelled");
    await hold("tenant", "settled", { createdAt: old, closedAt: old }); // last month
    await hold("member", "settled", { actual: 7n });
    const { body } = await get(a);
    const routes = Object.fromEntries(body.comparison.routes.map((r: any) => [r.route, r]));
    expect(routes["tenant-key"]).toMatchObject({ measuredMicros: "140", quotaMicros: null, status: "customer-budgets" });
    expect(routes["member-key"]).toMatchObject({ measuredMicros: "7", quotaMicros: null });
    expect(routes.platform).toMatchObject({ measuredMicros: "0", status: "off" });
    expect(body.comparison.budgets).toEqual([expect.objectContaining({ scope: "company", id: a.companyId, limitMicros: "1000000", measuredMicros: "147", status: "within" })]);
    expect(body.comparison.stops).toEqual([]);
    // The platform pays for no provider call: a single one is a breach.
    await hold("platform", "settled", { actual: 1n });
    const breach = (await get(a)).body.comparison;
    expect(breach.stops.length).toBeGreaterThan(0);
    // The other tenant sees none of it.
    expect((await get(b)).body.comparison.routes.every((r: any) => r.measuredMicros === "0")).toBe(true);
  });

  it("budgets count as the enforcement does: tenant and company, run costs above the holds, unpriced calls, unreadable budgets", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    await db.tenant.update({ where: { id: b.tenantId }, data: { monthlyBudgetUsd: 5 } });
    await db.company.update({ where: { id: b.companyId }, data: { config: { monthlyBudgetUsd: 1 } } });
    await db.run.create({ data: { pipelineId: b.pipelineId, status: "COMPLETED", costUsd: 2 } }); // a run from before the spend store: no hold
    const broken = await db.company.create({ data: { tenantId: b.tenantId, name: "Unreadable", slug: `u-${b.tenantId.slice(0, 8)}`, status: "ACTIVE", config: { monthlyBudgetUsd: "much" } } });
    await db.company.create({ data: { tenantId: b.tenantId, name: "Archived", slug: `r-${b.tenantId.slice(0, 8)}`, status: "ARCHIVED", config: { monthlyBudgetUsd: 1 } } });
    const first = (await get(b)).body;
    expect(first).toMatchObject({ companiesNotCompared: 0, unreadableBudgets: [{ scope: "company", id: broken.id }] });
    expect(first.comparison.budgets).toEqual([
      expect.objectContaining({ scope: "tenant", id: b.tenantId, limitMicros: "5000000", measuredMicros: "2000000", status: "within" }),
      expect.objectContaining({ scope: "company", id: b.companyId, limitMicros: "1000000", measuredMicros: "2000000", status: "reached" }),
    ]);
    expect(first.comparison.stops).toEqual([{ reason: "company-budget", approval: "raise-or-terminate" }]);
    // A call without a price makes what is left a lower bound, never zero.
    await db.activityLog.create({ data: { tenantId: b.tenantId, action: "model.cost.unknown", actor: "system", resource: "run" } });
    const second = (await get(b)).body.comparison;
    expect(second.routes.find((r: any) => r.route === "tenant-key").unknownCalls).toBe(1);
    expect(second.budgets[0].status).toBe("within-lower-bound");
  });
});
