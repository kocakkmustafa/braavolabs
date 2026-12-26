/**
 * BRA-240 PR-B — GET /inbox/waiting-count on a REAL Postgres (skips unless TEST_DATABASE_URL is set; db-harness.ts).
 * In CI this file runs twice: as the schema owner and as the restricted runtime role `aicos_app` (RLS applies).
 *
 *   1. counts PENDING approvals and stuck runs (FAILED, PAUSED, stale RUNNING) across ALL companies of the tenant
 *   2. never counts another tenant's rows (approvals or runs), in either direction
 *   3. 24 h window on runs; other buckets (working, needs_approval, done) and non-PENDING approvals are not counted
 *   4. the number equals the length of `GET /approvals?status=PENDING` (bell = list)
 *   5. the tenant comes from the session only: a hostile query string changes nothing
 */
import { describe, it, expect, beforeAll, afterAll, vi } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;
function getHandler(router: Router, method: string, path: string): Handler {
  const layer = (router as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
    .stack.find((l) => l.route?.path === path && l.route.methods[method]);
  if (!layer?.route) throw new Error(`No route ${method} ${path}`);
  return layer.route.stack[layer.route.stack.length - 1].handle;
}
const viewers = new Map<string, string>();
async function invoke(handler: Handler, req: Record<string, unknown>, tenantId: string) {
  const { runWithTenant } = await import("../../lib/tenant-context");
  const headers: Record<string, string> = {};
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(c: number) { this.statusCode = c; return this; },
    json(p: unknown) { this.body = p; return this; },
    setHeader(k: string, v: string) { headers[k] = v; },
  };
  let nextErr: unknown;
  await runWithTenant(tenantId, async () => {
    await handler({ body: {}, query: {}, auth: { tenantId, userId: viewers.get(tenantId) ?? randomUUID(), role: "OWNER" }, ...req }, res, (e?: unknown) => { nextErr = e; });
  });
  return { res, headers, nextErr };
}

d("GET /inbox/waiting-count on a real Postgres", () => {
  let db: PrismaClient;
  let a: Seed;
  let a2: Seed; // second company, same tenant as `a`
  let b: Seed;
  let count: Handler;
  let listApprovals: Handler;
  const tenants: string[] = [];

  const hoursAgo = (h: number) => new Date(Date.now() - h * 3_600_000);
  const approval = (seed: Seed, runId: string, status: "PENDING" | "APPROVED" = "PENDING") =>
    db.approval.create({ data: { id: randomUUID(), runId, type: "SPEND", status, description: "gate", tenantId: seed.tenantId } });
  const touch = (runId: string, at: Date) => db.$executeRaw`UPDATE runs SET updated_at = ${at} WHERE id = ${runId}`;
  const ask = async (seed: Seed, query: Record<string, unknown> = {}) => {
    const r = await invoke(count, { query }, seed.tenantId);
    expect(r.nextErr).toBeUndefined();
    return r.res.body as { approvals: number; stuck: number; stuckWindowHours: number };
  };

  beforeAll(async () => {
    db = makeClient();
    a = await seedTenant(db, "inb-a");
    b = await seedTenant(db, "inb-b");
    tenants.push(a.tenantId, b.tenantId);
    // a second company + pipeline in tenant A (the count must span companies)
    const company = await db.company.create({
      data: { id: randomUUID(), tenantId: a.tenantId, name: "Co-inb-a2", slug: `co-inb-a2-${a.tenantId.slice(0, 8)}`, status: "ACTIVE" },
    });
    const pipeline = await db.pipeline.create({ data: { id: randomUUID(), companyId: company.id, name: "P-inb-a2", trigger: "MANUAL", steps: [] as never } });
    for (const {tenantId, companyId} of [a, b]) {
      const userId = randomUUID();
      viewers.set(tenantId, userId);
      await db.user.create({ data: { id: userId, tenantId, email: userId+"@probe.invalid", role: "OWNER" } });
      await db.companyMember.create({ data: { tenantId, companyId, userId, role: "MEMBER" } });
    }
    await db.companyMember.create({ data: { tenantId: a.tenantId, companyId: company.id, userId: viewers.get(a.tenantId)!, role: "MEMBER" } });
    a2 = { tenantId: a.tenantId, companyId: company.id, pipelineId: pipeline.id };

    const { inboxRouter } = await import("../../modules/inbox/router");
    const { approvalRouter } = await import("../../modules/approval/router");
    count = getHandler(inboxRouter, "get", "/waiting-count");
    listApprovals = getHandler(approvalRouter, "get", "/");

    // tenant A: 2 pending approvals (one per company), 1 decided approval
    await approval(a, await seedRun(db, a, "WAITING_APPROVAL", "NEEDS_APPROVAL"));
    await approval(a2, await seedRun(db, a2, "WAITING_APPROVAL", "NEEDS_APPROVAL"));
    await approval(a, await seedRun(db, a, "RUNNING", "RUNNING"), "APPROVED");
    // tenant A stuck: FAILED (company 1), PAUSED (company 2), RUNNING with a stale heartbeat
    await seedRun(db, a, "FAILED", "FAILED");
    await seedRun(db, a2, "PAUSED", "PAUSED");
    const staleRun = await seedRun(db, a, "RUNNING", "RUNNING");
    await db.run.update({ where: { id: staleRun }, data: { heartbeatAt: hoursAgo(2) } });
    await touch(staleRun, hoursAgo(1));
    // tenant A NOT stuck: fresh RUNNING, COMPLETED, FAILED older than the window, legacy FAILED (state NULL) inside the window
    const fresh = await seedRun(db, a, "RUNNING", "RUNNING");
    await db.run.update({ where: { id: fresh }, data: { heartbeatAt: new Date() } });
    await seedRun(db, a, "COMPLETED", "COMPLETED");
    await touch(await seedRun(db, a, "FAILED", "FAILED"), hoursAgo(30));
    await seedRun(db, a, "FAILED"); // legacy row: state NULL, status FAILED → stuck, inside the window
    // tenant B: 3 pending approvals and 2 stuck runs that must never show up for A
    for (let i = 0; i < 3; i++) await approval(b, await seedRun(db, b, "WAITING_APPROVAL", "NEEDS_APPROVAL"));
    await seedRun(db, b, "FAILED", "FAILED");
    await seedRun(db, b, "PAUSED", "PAUSED");
  }, 60_000);

  afterAll(async () => {
    if (db) {
      await dropTenants(db, tenants);
      await db.$disconnect();
    }
  });

  it("counts pending approvals and stuck runs across all companies of the tenant", async () => {
    const r = await ask(a);
    expect(r.approvals).toBe(2);
    // FAILED + PAUSED + stale RUNNING + legacy FAILED = 4 (FAILED 30 h ago, fresh RUNNING and COMPLETED are out)
    expect(r.stuck).toBe(4);
    expect(r.stuckWindowHours).toBe(24);
  });

  it("never counts another tenant's rows, in either direction", async () => {
    expect(await ask(b)).toEqual({ approvals: 3, stuck: 2, stuckWindowHours: 24 });
    expect((await ask(a)).approvals).toBe(2);
  });

  it("is the same number as the approvals list the bell and the inbox show", async () => {
    const list = await invoke(listApprovals, { query: { status: "PENDING" } }, a.tenantId);
    expect(list.nextErr).toBeUndefined();
    expect((list.res.body as unknown[]).length).toBe((await ask(a)).approvals);
  });

  it("takes the tenant from the session only: hostile query parameters change nothing", async () => {
    const r = await ask(a, { tenantId: b.tenantId, companyId: b.companyId, status: "APPROVED", bucket: "done" });
    expect(r).toEqual(await ask(a));
  });

  it("leaves out what the run list leaves out: the anchors of a question to the phone and of a draft read there", async () => {
    const before = (await ask(a)).stuck;
    for (const prefix of ["pex_", "pdr_"]) {
      const id = await seedRun(db, a, "FAILED", "FAILED");
      await db.run.update({ where: { id }, data: { id: prefix + id } });
    }
    expect((await ask(a)).stuck).toBe(before);
  });

  it("is not cacheable", async () => {
    const r = await invoke(count, {}, a.tenantId);
    expect(r.headers["Cache-Control"]).toBe("no-store");
  });

  it("a tenant with nothing waiting gets zeros, not an error", async () => {
    const empty = await seedTenant(db, "inb-empty");
    tenants.push(empty.tenantId);
    expect(await ask(empty)).toEqual({ approvals: 0, stuck: 0, stuckWindowHours: 24 });
  });

  it("DGR-06: paginates native and cron expirations without leaking other rejections or tenants", async () => {
    const runId = await seedRun(db, a, "COMPLETED", "COMPLETED");
    const base = { runId, tenantId: a.tenantId, description: "expired", decidedAt: new Date() };
    const cron = { ...base, status: "REJECTED" as const, metadata: { closedBy: "system:expiry", secret: "private" } };
    const nativeId = randomUUID();
    const cronId = randomUUID();
    await db.approval.createMany({ data: [
      { ...base, status: "EXPIRED", id: nativeId },
      { ...cron, id: cronId },
      { ...cron, id: randomUUID(), metadata: { closedBy: "system:stop" } },
      { ...cron, id: randomUUID(), decidedAt: null },
      { ...cron, id: randomUUID(), tenantId: b.tenantId, runId: await seedRun(db, b, "COMPLETED", "COMPLETED") },
    ] });
    vi.stubEnv("APPROVAL_EXPIRY_NOTIFICATIONS", "true");
    try {
      const query = { status: "EXPIRED", limit: "1", tenantId: b.tenantId };
      const first = await invoke(listApprovals, { query }, a.tenantId);
      expect(first.nextErr).toBeUndefined();
      const cursor = first.headers["X-Next-Cursor"];
      expect(cursor).toBeTruthy();
      const last = await invoke(listApprovals, { query: { ...query, cursor } }, a.tenantId);
      expect(last.nextErr).toBeUndefined();
      expect(last.headers["X-Next-Cursor"]).toBeUndefined();
      const rows = [first, last].flatMap(r => r.res.body as Array<{ id: string; status: string }>);
      expect(rows.map(r => r.id).sort()).toEqual([nativeId, cronId].sort());
      expect(rows.every(r => r.status === "EXPIRED")).toBe(true);
      expect(JSON.stringify(rows)).not.toMatch(/system:expiry|private/);
      expect((await db.approval.findUniqueOrThrow({ where: { id: cronId } })).status).toBe("REJECTED");
    } finally { vi.unstubAllEnvs(); }
  });
});
