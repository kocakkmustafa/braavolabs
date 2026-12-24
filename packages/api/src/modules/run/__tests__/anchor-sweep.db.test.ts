import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();
vi.mock("../../../middleware/rateLimit", async (original) => ({
  ...(await original<typeof import("../../../middleware/rateLimit")>()),
  rateLimit: () => (_req: unknown, _res: unknown, next: () => void) => next(),
}));

// MOB-04: the question to the phone hangs on a run of its own (`pex_`). Past its deadline the sweep closes it for
// every tenant, whoever asks again or not; and it is no run a person started, so no list or count shows it.
it.skipIf(!hasTestDb)("closes only anchors past their deadline, in every tenant, and no list or count shows an anchor", async () => {
  const db = makeClient();
  const one = await seedTenant(db, "anchor1");
  const two = await seedTenant(db, "anchor2");
  const server = express().listen(0, "127.0.0.1");
  try {
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: one.tenantId, email: `${userId}@example.invalid`, role: "OWNER", emailVerifiedAt: new Date() } });
    await db.companyMember.create({ data: { tenantId: one.tenantId, userId, companyId: one.companyId, role: "OWNER" } });
    const past = new Date(Date.now() - 1_000), later = new Date(Date.now() + 300_000);
    const anchor = async (seed: typeof one, deadline: Date) => (await db.run.create({ data: { id: "pex_" + randomUUID(), pipelineId: seed.pipelineId,
      tenantId: seed.tenantId, workspaceId: seed.companyId, trigger: "manual", status: "WAITING_APPROVAL", state: "NEEDS_APPROVAL", input: {}, deadline } })).id;
    const status = async (id: string) => (await db.run.findUniqueOrThrow({ where: { id } })).status;
    const lapsed = [await anchor(one, past), await anchor(one, past), await anchor(two, past)];
    const live = await anchor(one, later);
    const waiting = await seedRun(db, one, "WAITING_APPROVAL", "NEEDS_APPROVAL");
    await db.run.update({ where: { id: waiting }, data: { deadline: past } });
    const running = await seedRun(db, one, "RUNNING", "RUNNING");

    // Lists and counts, with four anchors in the table.
    const { runRouter } = await import("../router");
    const { dashboardRouter } = await import("../../dashboard/router");
    const { billingRouter } = await import("../../billing/router");
    const { errorHandler } = await import("../../../middleware/error");
    const { buildCompanySummary } = await import("../../company/summary");
    const { runWithTenant, runWithoutTenant } = await import("../../../lib/tenant-context");
    const app = express();
    app.use(express.json());
    app.use("/runs", runRouter);
    app.use("/dashboard", dashboardRouter);
    app.use("/billing", billingRouter);
    app.use("/pipelines", (await import("../../pipeline/router")).pipelineRouter);
    app.use(errorHandler);
    server.removeAllListeners("request");
    server.on("request", app);
    if (!server.listening) await once(server, "listening");
    const read = async (path: string) => {
      const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}${path}`, { headers: {
        Authorization: "Bearer " + jwt.sign({ tenantId: one.tenantId, userId, role: "OWNER" }, process.env.JWT_SECRET!) } });
      expect([path, response.status]).toEqual([path, 200]);
      return response.json();
    };
    const mine = [running, waiting].sort();
    const listed = await read("/runs");
    expect((listed.runs as { id: string }[]).map(r => r.id).sort()).toEqual(mine);
    const recent = await read("/dashboard/runs");
    expect(recent.total).toBe(2);
    expect((recent.runs as { id: string }[]).map(r => r.id).sort()).toEqual(mine);
    expect(JSON.stringify(await read("/dashboard/usage"))).toMatch(/"(?:total|totalRuns)":2\b/);
    expect((await read(`/pipelines/${one.pipelineId}`)).runs.map((r: { id: string }) => r.id).sort()).toEqual(mine);
    expect((await read("/billing/usage")).live.runs).toBe(2);
    const summary = await runWithTenant(one.tenantId, () => buildCompanySummary(one.tenantId, one.companyId));
    expect(Object.values(summary.buckets).reduce((a, b) => a + b, 0)).toBe(2);

    const { sweepLapsedAnchors } = await import("../anchor-sweep");
    const sweep = () => runWithoutTenant("cron:anchor-sweeper", () => sweepLapsedAnchors({ tenantId: { in: [one.tenantId, two.tenantId] } }));
    expect(await sweep()).toBe(3);
    for (const id of lapsed) expect(await status(id)).toBe("CANCELLED");
    expect([await status(live), await status(waiting), await status(running)]).toEqual(["WAITING_APPROVAL", "WAITING_APPROVAL", "RUNNING"]);
    expect(await sweep()).toBe(0);
  } finally {
    server.close();
    await dropTenants(db, [one.tenantId, two.tenantId]);
    await db.$disconnect();
    const { prisma } = await import("../../../lib/db");
    await prisma.$disconnect();
    (await import("../../../lib/redis")).redis.disconnect();
  }
}, 60_000);
