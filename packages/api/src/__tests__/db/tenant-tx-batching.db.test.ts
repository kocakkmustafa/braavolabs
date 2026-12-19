/**
 * BRA-121 — per-request transaction batching on a REAL Postgres (skips unless TEST_DATABASE_URL is set; db-harness.ts).
 *
 *   1. MEASUREMENT: every `prisma.<model>` call used to open its own BEGIN/set_config/COMMIT. The hot dashboard reads now share ONE
 *      `tenantTx` (the count is the number of `$transaction` calls on the raw client; one call = one BEGIN + COMMIT). The table is printed
 *      so before/after can be compared; the assertions pin the "after" numbers.
 *   2. The dashboard `limit` is clamped to [1, 100] (a negative / huge / fractional value never reaches `take`).
 *   3. Push registration of one token stays serialized by the existing row locks (no extra advisory lock; see the test).
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import type { PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { randomUUID, createHash } from "node:crypto";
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
const viewer = randomUUID();
async function invoke(handler: Handler, query: Record<string, unknown>, tenantId: string, userId = viewer) {
  const { runWithTenant } = await import("../../lib/tenant-context");
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(c: number) { this.statusCode = c; return this; },
    json(p: unknown) { this.body = p; return this; },
    setHeader() { /* not needed */ },
  };
  let nextErr: unknown;
  await runWithTenant(tenantId, async () => {
    await handler({ body: {}, query, auth: { tenantId, userId, role: "OWNER" } }, res, (e?: unknown) => { nextErr = e; });
  });
  return { res, nextErr };
}

d("BRA-121 tenant transaction batching on a real Postgres", () => {
  let db: PrismaClient;
  let a: Seed;
  let router: Router;
  let agentId: string;
  let b: Seed;
  const bRuns: string[] = [];
  const tenants: string[] = [];
  let txCalls = 0;
  let restoreTx: () => void = () => undefined;
  const measured: Array<{ endpoint: string; transactions: number }> = [];

  /** Number of interactive transactions (BEGIN..COMMIT) one request opens on the raw client. */
  async function txCount(path: string, query: Record<string, unknown> = {}) {
    txCalls = 0;
    const r = await invoke(getHandler(router, "get", path), query, a.tenantId);
    expect(r.nextErr).toBeUndefined();
    measured.push({ endpoint: `GET /dashboard${path}`, transactions: txCalls });
    return { count: txCalls, body: r.res.body as Record<string, unknown> };
  }

  beforeAll(async () => {
    db = makeClient();
    a = await seedTenant(db, "bra121");
    await db.user.create({ data: { id: viewer, tenantId: a.tenantId, email: viewer+"@probe.invalid", passwordHash: "test-only", name: "viewer", role: "OWNER" } });
    await db.companyMember.create({ data: { tenantId: a.tenantId, companyId: a.companyId, userId: viewer, role: "MEMBER" } });
    tenants.push(a.tenantId);
    await seedRun(db, a, "RUNNING");
    const doneRun = await seedRun(db, a, "COMPLETED");
    agentId = randomUUID();
    await db.agent.create({ data: { id: agentId, companyId: a.companyId, name: "probe-agent", role: "writer", systemPrompt: "x" } });
    const t0 = new Date(Date.now() - 4_000);
    const step = (stepIndex: number, status: "COMPLETED" | "FAILED", costUsd: string) => db.runStep.create({
      data: { id: randomUUID(), runId: doneRun, agentId, stepIndex, name: `s${stepIndex}`, status, reasoning: "probe", costUsd, startedAt: t0, completedAt: new Date(t0.getTime() + 2_000) },
    });
    const s1 = await step(0, "COMPLETED", "0.5");
    await step(1, "COMPLETED", "0.25");
    const s3 = await step(2, "FAILED", "0.25");
    for (const [rs, toolName] of [[s1.id, "web"], [s1.id, "web"], [s3.id, "mail"]] as const) {
      await db.toolCall.create({ data: { id: randomUUID(), runStepId: rs, toolName } });
    }
    // Tenant isolation: a second tenant with MORE rows of every kind. Test DB role bypasses RLS, so only the app-level tenant
    // filters keep these out of tenant A's answers.
    b = await seedTenant(db, "bra121b");
    tenants.push(b.tenantId);
    for (const st of ["RUNNING", "RUNNING", "RUNNING", "FAILED", "FAILED"] as const) bRuns.push(await seedRun(db, b, st));
    const bDone = await seedRun(db, b, "COMPLETED");
    bRuns.push(bDone);
    for (const rid of [bRuns[0], bRuns[1]]) {
      await db.approval.create({ data: { id: randomUUID(), runId: rid, status: "PENDING", description: "other tenant" } });
    }
    const bAgent = randomUUID();
    await db.agent.create({ data: { id: bAgent, companyId: b.companyId, name: "other-agent", role: "writer", systemPrompt: "x" } });
    const bStep = await db.runStep.create({ data: { id: randomUUID(), runId: bDone, agentId: bAgent, stepIndex: 0, name: "b0", status: "COMPLETED", reasoning: "probe", costUsd: "9", startedAt: t0, completedAt: new Date(t0.getTime() + 9_000) } });
    for (const toolName of ["other", "other", "other", "web"]) await db.toolCall.create({ data: { id: randomUUID(), runStepId: bStep.id, toolName } });
    await db.activityLog.createMany({ data: ["run.failed", "governance.hard_stop", "company.create", "run.start"].map((action) => ({ id: randomUUID(), tenantId: b.tenantId, actor: "system", action, resource: "run", resourceId: doneRun })) });
    await db.activityLog.createMany({ data: ["company.create", "run.failed"].map((action) => ({ id: randomUUID(), tenantId: a.tenantId, actor: "system", action, resource: "run", resourceId: doneRun })) });
    ({ dashboardRouter: router } = await import("../../modules/dashboard/router"));
    const base = (globalThis as unknown as { basePrisma?: { $transaction: unknown } }).basePrisma;
    if (!base) throw new Error("raw client not exposed (NODE_ENV must not be production)");
    // Count by wrapping, not vi.spyOn: the spy swallowed the interactive transaction's return value on this client.
    const holder = base as { $transaction: (...a: unknown[]) => unknown };
    const original = holder.$transaction.bind(base);
    holder.$transaction = (...a: unknown[]) => { txCalls += 1; return original(...a); };
    restoreTx = () => { holder.$transaction = original; };
  });
  afterAll(async () => {
    console.log(`BRA-121 transactions per request (after):\n${measured.map((m) => `  ${m.endpoint}  ${m.transactions}`).join("\n")}`);
    restoreTx();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it("GET /health opens one transaction (was 3)", async () => {
    const r = await txCount("/health");
    expect(r.count).toBe(1);
    expect(r.body).toMatchObject({ activeCompanies: 1, activeRuns: 1, pendingApprovals: 0 });
  });
  it("GET /usage opens one transaction (was 3)", async () => {
    const r = await txCount("/usage");
    expect(r.count).toBe(1);
    expect(r.body).toMatchObject({ totalRuns: 2, completedRuns: 1, failedRuns: 0 });
  });
  it("GET /runs opens one transaction (was 2) and keeps rows + total", async () => {
    const r = await txCount("/runs");
    expect(r.count).toBe(1);
    expect(r.body).toMatchObject({ total: 2, limit: 50, offset: 0 });
    expect((r.body.runs as unknown[]).length).toBe(2);
  });
  it("GET /activity opens one transaction (was 2)", async () => {
    const r = await txCount("/activity");
    expect(r.count).toBe(1);
    expect(r.body).toMatchObject({ total: 2, limit: 50 });
  });
  it("GET /agent-performance opens one transaction (was 5)", async () => {
    const r = await txCount("/agent-performance");
    expect(r.count).toBe(1);
    const agent = (r.body.agents as Array<Record<string, unknown>>)[0];
    expect(agent).toMatchObject({ agentId, totalRuns: 3, completedRuns: 2, failedRuns: 1, totalCostUsd: 1, totalToolCalls: 3, avgDurationMs: 2000 });
    expect(r.body.toolDistribution).toEqual([{ toolName: "web", count: 2 }, { toolName: "mail", count: 1 }]);
  });

  it("never shows the other tenant's rows (every aggregated endpoint)", async () => {
    const runs = (await txCount("/runs")).body.runs as Array<{ id: string }>;
    expect(runs.some((r) => bRuns.includes(r.id))).toBe(false);
    const perf = (await txCount("/agent-performance")).body;
    expect((perf.agents as unknown[]).length).toBe(1);
    expect((perf.toolDistribution as Array<{ toolName: string }>).some((t) => t.toolName === "other")).toBe(false);
    const risk = await invoke(getHandler(router, "get", "/risk-events"), {}, a.tenantId);
    const events = risk.res.body as Array<{ tenantId: string; action: string }>;
    expect(events.map((e) => e.action)).toEqual(["run.failed"]);
    expect(events.every((e) => e.tenantId === a.tenantId)).toBe(true);
    const act = (await txCount("/activity", { includeReads: "1" })).body;
    expect(act.total).toBe(2);
    expect((act.logs as Array<{ tenantId: string }>).every((l) => l.tenantId === a.tenantId)).toBe(true);
  });

  it("clamps the client limit to [1, 100] and a negative offset to 0", async () => {
    for (const [given, expected] of [["-5", 1], ["9999", 100], ["2.9", 2], ["abc", 50], ["0", 50]] as const) {
      const r = await txCount("/runs", { limit: given, offset: "-3" });
      expect(r.body.limit, `limit=${given}`).toBe(expected);
      expect(r.body.offset).toBe(0);
    }
  });

  it("offset is a non-negative integer on /runs and /activity", async () => {
    for (const path of ["/runs", "/activity"]) {
      for (const [given, expected] of [["2.9", 2], ["-3", 0], ["abc", 0], ["7", 7]] as const) {
        const r = await txCount(path, { offset: given });
        expect(r.body.offset, `${path} offset=${given}`).toBe(expected);
      }
    }
  });

  it("clamps the limit on /activity and /risk-events too", async () => {
    const c = await seedTenant(db, "bra121c");
    tenants.push(c.tenantId);
    const runId = await seedRun(db, c, "FAILED");
    const reader = randomUUID();
    await db.user.create({ data: { id: reader, tenantId: c.tenantId, email: reader+"@probe.invalid", role: "MEMBER" } });
    await db.companyMember.create({ data: { tenantId: c.tenantId, companyId: c.companyId, userId: reader } });
    await db.activityLog.createMany({ data: Array.from({ length: 105 }, () => ({ id: randomUUID(), tenantId: c.tenantId, actor: "system", action: "run.failed", resource: "run", resourceId: runId })) });
    for (const [given, expected] of [["-5", 1], ["9999", 100], ["2.9", 2], ["abc", 50]] as const) {
      const act = await invoke(getHandler(router, "get", "/activity"), { limit: given }, c.tenantId, reader);
      expect((act.res.body as { limit: number }).limit, `activity limit=${given}`).toBe(expected);
      expect((act.res.body as { logs: unknown[] }).logs.length).toBe(expected);
      const risk = await invoke(getHandler(router, "get", "/risk-events"), { limit: given }, c.tenantId, reader);
      expect((risk.res.body as unknown[]).length, `risk-events limit=${given}`).toBe(expected);
    }
  });

  // Decision: no extra advisory lock on push registration. The existing FOR UPDATE chain (session, then the global token fence)
  // already serializes same-token registrations in one lock order; this pins the outcome under concurrency.
  it("concurrent registrations of the same token neither deadlock nor duplicate the device", async () => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const ownership = await import("../../lib/pushOwnership");
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: a.tenantId, email: `${userId}@probe.invalid`, passwordHash: "test-only", name: "probe", role: "OWNER" } });
    const actor = { userId, tenantId: a.tenantId, pushSessionId: randomUUID() };
    expect(await runWithTenant(a.tenantId, () => ownership.createPushSession(actor, actor.pushSessionId, new Date(Date.now() + 60_000)))).toBe(true);
    const token = `ExponentPushToken[bra121-${randomUUID()}]`;
    const hash = createHash("sha256").update(token).digest("hex");
    try {
      const results = await Promise.all(Array.from({ length: 8 }, () =>
        runWithTenant(a.tenantId, () => ownership.registerPushDevice(actor, { token, revision: 1, platform: "ios", locale: "en" }))));
      expect(results.every((v) => v.success && v.revision === 1)).toBe(true);
      expect(await db.device.count({ where: { userId, pushTokenHash: hash } })).toBe(1);
    } finally {
      await db.$executeRaw`DELETE FROM push_token_fences WHERE token_hash = ${hash}`;
    }
  });
});
