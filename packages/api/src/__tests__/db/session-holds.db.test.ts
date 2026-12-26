// KOD-10 / KOD-11: reservations of client sessions (spend_session_holds, kind
// `code`) through the production client, as the owner and as aicos_app.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";
import { runWithTenant } from "../../lib/tenant-context";
import { settledMicros, worstCaseMicros } from "../../modules/spend-cap/route-policy";

bindEnvToTestDb();
const MODEL = "deepseek-chat";
const size = { inputBytes: 4_000, messageCount: 2, maxOutputTokens: 1_000 };
const REPORTED_AT = new Date().toISOString();
const MAX = worstCaseMicros(MODEL, size)!;

type Role = "tenant" | "own";
const start = () => { const n = new Date(); return new Date(Date.UTC(n.getUTCFullYear(), n.getUTCMonth(), 1)); };

describe.skipIf(!hasTestDb)("session holds", () => {
  let db: ReturnType<typeof makeClient>;
  const tenants: string[] = [];
  beforeAll(() => { db = makeClient(); });
  afterAll(async () => { await dropTenants(db, tenants); await db.$disconnect(); });

  async function world(budgetUsd: { tenant?: number; company?: number } = {}) {
    const seed = await seedTenant(db, "kod10");
    tenants.push(seed.tenantId);
    if (budgetUsd.tenant !== undefined) await db.tenant.update({ where: { id: seed.tenantId }, data: { monthlyBudgetUsd: budgetUsd.tenant } });
    if (budgetUsd.company !== undefined) {
      await db.company.update({ where: { id: seed.companyId }, data: { config: { monthlyBudgetUsd: budgetUsd.company } } });
    }
    return { seed, user: await person(seed) };
  }
  async function person(seed: Seed, member = true) {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, role: "MEMBER" } });
    if (member) await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId: id } });
    return id;
  }
  const ask = (seed: Seed, over: Record<string, unknown> = {}) => ({ version: "session-hold.v1", callId: `c.${randomUUID()}`, sessionId: "s1",
    companyId: seed.companyId, provider: "DEEPSEEK", model: MODEL, ...size, ...over });
  const store = () => import("../../lib/session-hold-store");
  async function inTenant<T>(tenantId: string, fn: (tx: never) => Promise<T>): Promise<T> {
    const { tenantTx } = await import("../../lib/db");
    return runWithTenant(tenantId, () => tenantTx(tx => fn(tx as never)));
  }
  const reserve = async (seed: Seed, userId: string, body: unknown, reach: Role = "own") => {
    const s = await store();
    return inTenant(seed.tenantId, tx => s.reserveSessionHold(tx, seed.tenantId, { userId, reach }, body));
  };
  const settle = async (seed: Seed, userId: string, hold: ReturnType<typeof ask>, inputTokens = 100, outputTokens = 50, reach: Role = "own") => {
    const s = await store();
    return inTenant(seed.tenantId, tx => s.settleSessionHold(tx, seed.tenantId, { userId, reach },hold.callId, { hold, inputTokens, outputTokens }));
  };
  const cancel = async (seed: Seed, userId: string, hold: ReturnType<typeof ask>) => {
    const s = await store();
    return inTenant(seed.tenantId, tx => s.cancelSessionHold(tx, seed.tenantId, userId, hold.callId, { hold }));
  };
  const usage = async (seed: Seed) => {
    const { clientUsage } = await import("../../lib/usage-report-store");
    return inTenant(seed.tenantId, tx => clientUsage(tx, seed.tenantId, { companyId: seed.companyId, projectId: "", agentId: "", runId: "" }, start()));
  };
  const report = async (seed: Seed, userId: string, hold: ReturnType<typeof ask>, over: Record<string, unknown> = {}) => {
    const { recordUsageReport } = await import("../../lib/usage-report-store");
    return inTenant(seed.tenantId, tx => recordUsageReport(tx, seed.tenantId, { userId, reach: "tenant" }, {
      version: "client-usage-report.v1", callId: hold.callId, route: "tenant-key", provider: "DEEPSEEK", model: MODEL,
      inputTokens: 100, outputTokens: 50, reportedAt: REPORTED_AT, scope: { companyId: seed.companyId }, ...over }));
  };
  const rows = (seed: Seed) => db.spendSessionHold.findMany({ where: { tenantId: seed.tenantId }, orderBy: { createdAt: "asc" } });

  it("asks for nothing without a budget or for a local model, and stores nothing", async () => {
    const free = await world();
    expect(await reserve(free.seed, free.user, ask(free.seed))).toEqual({ status: "not-required" });
    const set = await world({ tenant: 5 });
    expect(await reserve(set.seed, set.user, ask(set.seed, { provider: "OLLAMA", model: "qwen3-coder" }))).toEqual({ status: "not-required" });
    expect([...await rows(free.seed), ...await rows(set.seed)]).toEqual([]);
  });

  it("reserves the server's worst case once per call id and settles at the server's price", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const hold = ask(seed);
    expect(await reserve(seed, user, hold)).toEqual({ status: "reserved", maximumMicros: MAX.toString() });
    expect(await reserve(seed, user, hold)).toEqual({ status: "reserved", maximumMicros: MAX.toString() });
    expect(await reserve(seed, user, { ...hold, maxOutputTokens: 5 })).toEqual({ status: "conflict" });
    expect(await rows(seed)).toMatchObject([{ state: "open", maximum: MAX, sessionKind: "code", userId: user, companyId: seed.companyId }]);
    expect((await usage(seed)).tenant).toBe(MAX);
    const actual = settledMicros(MODEL, 100, 50)!;
    expect(await settle(seed, user, hold)).toEqual({ status: "settled", actualMicros: actual.toString() });
    expect(await settle(seed, user, hold)).toEqual({ status: "settled", actualMicros: actual.toString() });
    expect(await settle(seed, user, hold, 1_000_000, 50)).toEqual({ status: "conflict" });
    expect(await cancel(seed, user, hold)).toEqual({ status: "conflict" });
    expect(await reserve(seed, user, hold)).toEqual({ status: "conflict" });
    const { tenant, company } = await usage(seed);
    expect([tenant, company]).toEqual([actual, actual]);
  });

  it("prices the written and the read part of a prompt the client names, and the same statement again alike", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const s = await store();
    const hold = ask(seed, { provider: "OPENAI", model: "gpt-6-sol" });
    expect(await reserve(seed, user, hold)).toMatchObject({ status: "reserved" });
    const state = (over: Record<string, unknown>) => inTenant(seed.tenantId, tx => s.settleSessionHold(tx, seed.tenantId, { userId: user, reach: "own" },
      hold.callId, { hold, inputTokens: 1_000, outputTokens: 0, ...over }));
    expect(await state({ cacheWriteTokens: 600, cacheReadTokens: 401 })).toEqual({ status: "invalid" });
    const said = { cacheWriteTokens: 600, cacheReadTokens: 400 };
    expect(await state(said)).toEqual({ status: "settled", actualMicros: "1580" });
    expect(await state(said)).toEqual({ status: "settled", actualMicros: "1580" });
    expect(await state({})).toEqual({ status: "conflict" });
    expect((await usage(seed)).tenant).toBe(1_580n);
    // The audit row of the close explains the amount: counts and parts, once.
    const closes = (tenantId: string) => db.activityLog.findMany({ where: { tenantId, action: "session.hold.settle" }, select: { details: true } });
    expect(await closes(seed.tenantId)).toMatchObject([{ details: { inputTokens: 1_000, outputTokens: 0, ...said, actualMicros: "1580" } }]);
    // A client that names no parts: the row does not claim zero.
    const old = await world({ tenant: 5 }), plain = ask(old.seed);
    await reserve(old.seed, old.user, plain);
    await settle(old.seed, old.user, plain);
    const [{ details }] = await closes(old.seed.tenantId);
    expect(details).toMatchObject({ inputTokens: 100, outputTokens: 50 });
    expect(Object.keys(details as object).filter(k => k.startsWith("cache"))).toEqual([]);
  });

  it("marks a close that says the whole prompt was read from the cache, once, at the same price", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const s = await store();
    const hold = ask(seed, { provider: "OPENAI", model: "gpt-6-sol", inputBytes: 40_000 });
    await reserve(seed, user, hold);
    const close = (cacheReadTokens: number, h = hold) => inTenant(seed.tenantId, tx => s.settleSessionHold(tx, seed.tenantId, { userId: user, reach: "own" },
      h.callId, { hold: h, inputTokens: 10_000, outputTokens: 0, cacheReadTokens }));
    for (let i = 0; i < 2; i++) expect(await close(10_000)).toEqual({ status: "settled", actualMicros: "2000" });
    const usual = { ...hold, callId: `c.${randomUUID()}` };
    await reserve(seed, user, usual);
    expect(await close(9_856, usual)).toEqual({ status: "settled", actualMicros: "2260" });
    const { listUnusualCache } = await import("../../lib/usage-report-store");
    expect(await inTenant(seed.tenantId, tx => listUnusualCache(tx, seed.tenantId))).toEqual({ next: null, calls: [{ id: expect.any(String),
      callId: hold.callId, markedAt: expect.any(String), reportedBy: user, source: "hold", companyId: seed.companyId, provider: "OPENAI", model: "gpt-6-sol",
      inputTokens: 10_000, outputTokens: 0, cacheWriteTokens: 0, cacheReadTokens: 10_000, costMicros: "2000", withoutCacheMicros: "20000" }] });
    expect((await usage(seed)).tenant).toBe(4_260n);
  });

  it("refuses without room, a price, a readable budget or a company to count against", async () => {
    const { seed, user } = await world({ tenant: 0.01 });
    const big = { maxOutputTokens: 2_000_000 };
    expect(await reserve(seed, user, ask(seed, big))).toEqual({ status: "refused", reason: "budget" });
    expect(await reserve(seed, user, ask(seed, { model: "no-such-model" }))).toEqual({ status: "refused", reason: "unpriced" });
    expect(await reserve(seed, user, ask(seed, { provider: "CUSTOM" }))).toEqual({ status: "refused", reason: "unpriced" });
    expect(await reserve(seed, user, ask(seed, { provider: "OLLAMA", model: "gpt-oss:120b-cloud" }))).toEqual({ status: "refused", reason: "unpriced" });
    expect(await rows(seed)).toEqual([]);

    const own = await world({ company: 0.01 });
    expect(await reserve(own.seed, own.user, ask(own.seed, big))).toEqual({ status: "refused", reason: "budget" });
    expect(await reserve(own.seed, own.user, ask(own.seed, { companyId: undefined }))).toEqual({ status: "refused", reason: "company-needed" });
    expect((await reserve(own.seed, own.user, ask(own.seed))).status).toBe("reserved");
    await db.company.update({ where: { id: own.seed.companyId }, data: { config: { monthlyBudgetUsd: "much" } } });
    expect(await reserve(own.seed, own.user, ask(own.seed))).toEqual({ status: "refused", reason: "budget-unreadable" });
  });

  it("lets only one of two calls side by side take the last room", async () => {
    const { seed, user } = await world({ tenant: 0.01 });
    const colleague = await person(seed);
    // Each needs more than half of the budget.
    const big = { inputBytes: 1, messageCount: 1, maxOutputTokens: 1 };
    while (worstCaseMicros(MODEL, big)! <= 5_500n) big.maxOutputTokens += 100;
    expect(worstCaseMicros(MODEL, big)!).toBeLessThanOrEqual(10_000n);
    const answers = await Promise.all([reserve(seed, user, ask(seed, big)), reserve(seed, colleague, ask(seed, big))]);
    expect(answers.map(a => a.status).sort()).toEqual(["refused", "reserved"]);
    expect(await rows(seed)).toHaveLength(1);
  });

  it("keeps people, companies and tenants apart", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const colleague = await person(seed);
    const outsider = await person(seed, false);
    const other = await world({ tenant: 5 });
    const hold = ask(seed);
    await reserve(seed, user, hold);
    expect(await settle(seed, colleague, hold)).toEqual({ status: "unknown-hold" });
    expect(await cancel(seed, colleague, hold)).toEqual({ status: "unknown-hold" });
    expect(await settle(other.seed, other.user, hold)).toEqual({ status: "unknown-hold" });
    expect((await usage(other.seed)).tenant).toBe(0n);
    expect(await reserve(seed, outsider, ask(seed))).toEqual({ status: "unknown-scope" });
    expect((await reserve(seed, outsider, ask(seed), "tenant")).status).toBe("reserved");
    expect(await reserve(seed, user, ask(other.seed))).toEqual({ status: "unknown-scope" });
    expect(await reserve(seed, other.user, ask(seed), "tenant")).toEqual({ status: "unknown-scope" });
    expect(await reserve(seed, "", ask(seed))).toEqual({ status: "invalid" });
    // Changed sizes or another provider do not close it; the right description does.
    expect(await cancel(seed, user, { ...hold, provider: "OPENAI" })).toEqual({ status: "conflict" });
    expect(await cancel(seed, user, hold)).toEqual({ status: "cancelled" });
    expect(await cancel(seed, user, hold)).toEqual({ status: "cancelled" });
    expect(await settle(seed, user, hold)).toEqual({ status: "conflict" });
    // The table itself wants a person for this kind.
    await expect(db.spendSessionHold.create({ data: { tenantId: seed.tenantId, callId: "x", binding: "b", sessionKind: "code", sessionId: "s",
      model: MODEL, keySource: "tenant", payer: "tenant", maximum: 1n, state: "open" } })).rejects.toThrow();
  });

  it("records an overshoot in full and never halts the tenant", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const hold = ask(seed);
    await reserve(seed, user, hold);
    const actual = settledMicros(MODEL, 1_000_000, 100_000)!;
    expect(actual).toBeGreaterThan(MAX);
    // More than ten times the reservation: a member's statement is not taken, an administrator's is.
    expect(actual).toBeGreaterThan(10n * MAX);
    expect(await settle(seed, user, hold, 1_000_000, 100_000)).toEqual({ status: "invalid" });
    expect(await settle(seed, user, hold, 1_000_000, 100_000, "tenant")).toEqual({ status: "settled", actualMicros: actual.toString() });
    expect((await usage(seed)).tenant).toBe(actual);
    expect((await db.spendFence.findUnique({ where: { tenantId: seed.tenantId } }))?.halted).toBe(false);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "budget.session.overrun" } })).toBe(1);
    expect((await reserve(seed, user, ask(seed))).status).toBe("reserved");
  });

  it("limits the open holds of one person, not of a colleague", async () => {
    const { seed, user } = await world({ tenant: 500 });
    const { OPEN_HOLDS_PER_PERSON } = await store();
    await db.spendSessionHold.createMany({ data: Array.from({ length: OPEN_HOLDS_PER_PERSON }, (_, i) => ({ tenantId: seed.tenantId, callId: `o${i}`,
      userId: user, binding: "b", sessionKind: "code", sessionId: "s", model: MODEL, keySource: "tenant", payer: "tenant", maximum: 1n, state: "open" })) });
    expect(await reserve(seed, user, ask(seed))).toEqual({ status: "refused", reason: "open-limit" });
    expect((await reserve(seed, await person(seed), ask(seed))).status).toBe("reserved");
  });

  it("sweeps an old open hold at its worst case, then a late close is a conflict", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const hold = ask(seed);
    await reserve(seed, user, hold);
    const { sweepSessionHolds } = await store();
    const day = 86_400_000;
    expect(await sweepSessionHolds(seed.tenantId, { now: Date.now() + day - 60_000, graceMs: day })).toBe(0);
    expect(await sweepSessionHolds(seed.tenantId, { now: Date.now() + day + 60_000, graceMs: day })).toBe(1);
    expect(await rows(seed)).toMatchObject([{ state: "settled", actual: MAX }]);
    expect(await settle(seed, user, hold)).toEqual({ status: "conflict" });
    expect(await cancel(seed, user, hold)).toEqual({ status: "conflict" });
    expect((await usage(seed)).tenant).toBe(MAX);
  });

  it("the hourly settlement sweeps every tenant's session holds", async () => {
    const both = [await world({ tenant: 5 }), await world({ tenant: 5 })];
    for (const w of both) await reserve(w.seed, w.user, ask(w.seed));
    const { anyOpenHold, runHoldSettlement } = await import("../../lib/hold-settlement");
    const { prisma } = await import("../../lib/db");
    // Other database files run beside this one on the same database. With its clock a day ahead the sweep
    // would close their open holds too, so it gets only this test's tenants.
    const ids = both.map(w => w.seed.tenantId);
    const listed = vi.spyOn(prisma.tenant, "findMany")
      .mockImplementation((() => db.tenant.findMany({ where: { id: { in: ids } }, select: { id: true } })) as never);
    try {
      expect(await anyOpenHold()).toBe(true); // decides whether the sweep runs while the cap is off
      listed.mockClear();
      expect(await runHoldSettlement({ now: Date.now() + 86_400_000 + 60_000 })).toEqual({ tenants: 2, settled: 2, skipped: 0, errors: 0 });
      expect(listed).toHaveBeenCalledOnce();
      expect(listed.mock.calls[0][0]).not.toHaveProperty("where"); // it asks for every tenant
      expect(await anyOpenHold()).toBe(false);
    } finally { listed.mockRestore(); }
    for (const w of both) expect((await rows(w.seed))[0].state).toBe("settled");
  });

  it("counts one call once when the same call is also reported", async () => {
    const { seed, user } = await world({ tenant: 5, company: 5 });
    const cost = settledMicros(MODEL, 100, 50)!;
    const first = ask(seed);
    await reserve(seed, user, first);
    expect(await report(seed, user, first, { model: "deepseek-reasoner" })).toEqual({ status: "conflict" });
    expect(await report(seed, await person(seed), first)).toEqual({ status: "conflict" });
    expect(await report(seed, user, first)).toEqual({ status: "recorded", costMicros: cost.toString() });
    expect((await rows(seed))[0].state).toBe("cancelled");
    expect(await report(seed, user, first)).toMatchObject({ status: "duplicate" });
    expect(await usage(seed)).toMatchObject({ tenant: cost, company: cost });

    // Closed with an amount before the report came: the amount is taken off again.
    const second = ask(seed);
    await reserve(seed, user, second);
    await settle(seed, user, second, 700, 70);
    await report(seed, user, second);
    expect(await usage(seed)).toMatchObject({ tenant: 2n * cost, company: 2n * cost });

    // A reported call cannot be reserved afterwards.
    const third = ask(seed);
    await report(seed, user, third);
    expect(await reserve(seed, user, third)).toEqual({ status: "conflict" });
  });

  it("bounds one MEMBER's calls like their usage reports, not an administrator's", async () => {
    const { seed, user } = await world({ tenant: 100_000 });
    expect(await reserve(seed, user, ask(seed, { inputBytes: 8_000_001 }))).toEqual({ status: "invalid" });
    expect(await reserve(seed, user, ask(seed, { maxOutputTokens: 2_000_001 }))).toEqual({ status: "invalid" });
    const hold = ask(seed);
    await reserve(seed, user, hold);
    expect(await settle(seed, user, hold, 2_000_001)).toEqual({ status: "invalid" });
    expect((await rows(seed))[0].state).toBe("open");
    expect((await settle(seed, user, hold, 2_000_001, 1, "tenant")).status).toBe("settled");
    // The member's share of the day is used up; a colleague still reserves.
    await db.spendSessionHold.createMany({ data: Array.from({ length: 1_999 }, () => ({ tenantId: seed.tenantId, callId: randomUUID(), userId: user,
      binding: "b", sessionKind: "code" as const, sessionId: "s", model: MODEL, keySource: "tenant", payer: "tenant", maximum: 1n,
      state: "open" as const })) });
    await db.spendSessionHold.updateMany({ where: { tenantId: seed.tenantId, state: "open" }, data: { state: "cancelled", closedAt: new Date() } });
    expect(await reserve(seed, user, ask(seed))).toEqual({ status: "refused", reason: "quota" });
    expect((await reserve(seed, await person(seed), ask(seed))).status).toBe("reserved");
  });

  it("lets a report name the company that its reservation did not know", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const cost = settledMicros(MODEL, 100, 50)!;
    for (const closed of [false, true]) {
      const hold = ask(seed, { companyId: undefined });
      expect((await reserve(seed, user, hold)).status).toBe("reserved");
      if (closed) await settle(seed, user, hold);
      expect((await report(seed, user, hold)).status).toBe("recorded");
    }
    expect(await usage(seed)).toMatchObject({ tenant: 2n * cost, company: 2n * cost });
  });

  it("counts a cut call that was reserved as its reservation, and later calls go on", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const hold = ask(seed);
    await reserve(seed, user, hold);
    const cut = { inputTokens: null, outputTokens: null };
    expect(await report(seed, user, hold, cut)).toEqual({ status: "recorded", costMicros: null });
    expect(await report(seed, user, hold, cut)).toEqual({ status: "duplicate", costMicros: null });
    expect(await usage(seed)).toMatchObject({ tenant: MAX, company: MAX, unknownCostCalls: 0 });
    const next = ask(seed);
    expect((await reserve(seed, user, next)).status).toBe("reserved");
    await cancel(seed, user, next);

    // Readers still see an unknown cost, dated in the report's own month, until an administrator states it; then that counts instead.
    const { listUnknownReports, readUsageReports, settleUsageReport } = await import("../../lib/usage-report-store");
    const read = () => inTenant(seed.tenantId, tx => readUsageReports(tx, seed.tenantId, { userId: user, reach: "tenant" }, { companyId: seed.companyId, callId: hold.callId }));
    expect(await read()).toMatchObject({ reports: [{ costMicros: null, costSource: null }] });
    expect((await inTenant(seed.tenantId, tx => listUnknownReports(tx, seed.tenantId))).reports).toMatchObject([{ callId: hold.callId, settledCostMicros: null }]);
    const [stored, log] = await Promise.all([db.usageReport.findFirstOrThrow({ where: { tenantId: seed.tenantId } }),
      db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, action: "usage.report.bound" } })]);
    expect(log.createdAt).toEqual(stored.receivedAt);
    expect(await inTenant(seed.tenantId, tx => settleUsageReport(tx, seed.tenantId, user, hold.callId,
      { version: "usage-report-settlement.v1", costMicros: "7", reason: "from the bill" }))).toEqual({ status: "settled", costMicros: "7" });
    expect(await usage(seed)).toMatchObject({ tenant: 7n, company: 7n, unknownCostCalls: 0 });
    expect(await read()).toMatchObject({ reports: [{ costMicros: "7", costSource: "settled" }] });
  });

  it("stops every further reservation while a call without one has no known cost", async () => {
    const { seed, user } = await world({ tenant: 5 });
    const hold = ask(seed);
    expect(await report(seed, user, hold, { inputTokens: null, outputTokens: null })).toEqual({ status: "recorded", costMicros: null });
    expect(await reserve(seed, user, ask(seed))).toEqual({ status: "refused", reason: "unknown-cost" });
  });

  it("answers over HTTP only with the switch on, with the caller's own rights", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.resetModules();
    const { default: express } = await import("express");
    const context = await import("../../lib/tenant-context");
    const caller = { tenantId: "", userId: "", role: "MEMBER" };
    vi.doMock("../../middleware/auth", () => ({ authMiddleware: (req: { auth?: unknown }, _r: unknown, next: () => void) => {
      req.auth = { ...caller }; void context.runWithTenant(caller.tenantId, async () => next());
    } }));
    vi.doMock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _r: unknown, next: () => void) => next() }));
    const { sessionHoldRouter } = await import("../../modules/spend-cap/session-hold-router");
    const server = express().use(express.json()).use("/h", sessionHoldRouter).listen(0);
    try {
      const { seed, user } = await world({ tenant: 5 });
      Object.assign(caller, { tenantId: seed.tenantId, userId: user });
      const { port } = server.address() as { port: number };
      const post = async (path: string, body: unknown) => {
        const res = await fetch(`http://127.0.0.1:${port}/h${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        return { status: res.status, body: await res.json().catch(() => null) };
      };
      const hold = ask(seed);
      expect(await post("/", hold)).toEqual({ status: 201, body: { status: "reserved", maximumMicros: MAX.toString() } });
      expect(await post(`/${hold.callId}/settle`, { hold, inputTokens: 1, outputTokens: 1 })).toMatchObject({ status: 200, body: { status: "settled" } });
      expect((await post(`/${hold.callId}/cancel`, { hold })).status).toBe(409);
      expect((await post(`/other/cancel`, { hold })).status).toBe(400);
      expect((await post("/", { ...hold, prompt: "text" })).status).toBe(400);
      caller.role = "VIEWER";
      expect((await post("/", ask(seed))).status).toBe(403);
      caller.role = "MEMBER";
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      expect((await post("/", ask(seed))).status).toBe(404);
    } finally {
      server.close(); vi.unstubAllEnvs(); vi.doUnmock("../../middleware/auth"); vi.doUnmock("../../middleware/rateLimit"); vi.resetModules();
    }
  });
});
