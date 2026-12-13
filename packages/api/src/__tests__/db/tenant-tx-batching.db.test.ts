/**
 * BRA-121 — per-request transaction batching on a REAL Postgres (skips unless TEST_DATABASE_URL is set; db-harness.ts).
 *
 *   1. MEASUREMENT: every `prisma.<model>` call used to open its own BEGIN/set_config/COMMIT. The hot dashboard reads now share ONE
 *      `tenantTx` (the count is the number of `$transaction` calls on the raw client; one call = one BEGIN + COMMIT). The table is printed
 *      so before/after can be compared; the assertions pin the "after" numbers.
 *   2. The dashboard `limit` is clamped to [1, 100] (a negative / huge / fractional value never reaches `take`).
 *   3. Push registration serializes per (tenant, token) on a `pg_advisory_xact_lock`, inside the tenantTx.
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
async function invoke(handler: Handler, query: Record<string, unknown>, tenantId: string) {
  const { runWithTenant } = await import("../../lib/tenant-context");
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(c: number) { this.statusCode = c; return this; },
    json(p: unknown) { this.body = p; return this; },
    setHeader() { /* not needed */ },
  };
  let nextErr: unknown;
  await runWithTenant(tenantId, async () => {
    await handler({ body: {}, query, auth: { tenantId, userId: randomUUID(), role: "OWNER" } }, res, (e?: unknown) => { nextErr = e; });
  });
  return { res, nextErr };
}

d("BRA-121 tenant transaction batching on a real Postgres", () => {
  let db: PrismaClient;
  let a: Seed;
  let router: Router;
  let agentId: string;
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
    expect(r.body).toMatchObject({ total: 0, limit: 50 });
  });
  it("GET /agent-performance opens one transaction (was 5)", async () => {
    const r = await txCount("/agent-performance");
    expect(r.count).toBe(1);
    const agent = (r.body.agents as Array<Record<string, unknown>>)[0];
    expect(agent).toMatchObject({ agentId, totalRuns: 3, completedRuns: 2, failedRuns: 1, totalCostUsd: 1, totalToolCalls: 3, avgDurationMs: 2000 });
    expect(r.body.toolDistribution).toEqual([{ toolName: "web", count: 2 }, { toolName: "mail", count: 1 }]);
  });

  it("clamps the client limit to [1, 100] and a negative offset to 0", async () => {
    for (const [given, expected] of [["-5", 1], ["9999", 100], ["2.9", 2], ["abc", 50], ["0", 50]] as const) {
      const r = await txCount("/runs", { limit: given, offset: "-3" });
      expect(r.body.limit, `limit=${given}`).toBe(expected);
      expect(r.body.offset).toBe(0);
    }
  });

  it("push registration waits on the per-(tenant, token) advisory lock", async () => {
    const { runWithTenant } = await import("../../lib/tenant-context");
    const ownership = await import("../../lib/pushOwnership");
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: a.tenantId, email: `${userId}@probe.invalid`, passwordHash: "test-only", name: "probe", role: "OWNER" } });
    const actor = { userId, tenantId: a.tenantId, pushSessionId: randomUUID() };
    expect(await runWithTenant(a.tenantId, () => ownership.createPushSession(actor, actor.pushSessionId, new Date(Date.now() + 60_000)))).toBe(true);
    const token = `ExponentPushToken[bra121-${randomUUID()}]`;
    const hash = createHash("sha256").update(token).digest("hex");
    try {
      let release!: () => void;
      const held = new Promise<void>((r) => { release = r; });
      let locked!: () => void;
      const lockTaken = new Promise<void>((r) => { locked = r; });
      // A rival holds the same (tenant, token) key in another connection.
      const rival = db.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${a.tenantId}:${hash}`}, 0))`;
        locked();
        await held;
      }, { timeout: 30_000 });
      await lockTaken;
      let done = false;
      const reg = runWithTenant(a.tenantId, () => ownership.registerPushDevice(actor, { token, revision: 1, platform: "ios", locale: "en" })).then((v) => { done = true; return v; });
      await new Promise((r) => setTimeout(r, 600));
      expect(done, "registration must block while the key is held").toBe(false);
      release();
      await rival;
      expect(await reg).toEqual({ success: true, revision: 1 });
    } finally {
      await db.$executeRaw`DELETE FROM push_token_fences WHERE token_hash = ${hash}`;
    }
  });
});
