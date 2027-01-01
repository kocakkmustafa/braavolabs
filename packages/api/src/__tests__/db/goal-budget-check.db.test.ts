// EK2-02 d: the budget posture of a goal review against the server's own ledger,
// through the production Prisma client (runtime role when
// TEST_RUNTIME_DATABASE_URL is set). Synthetic rows only, no provider call.
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed, waitOutMonthEnd } from "./db-harness";
import { runWithTenant } from "../../lib/tenant-context";
import { settledMicros } from "../../modules/spend-cap/route-policy";

bindEnvToTestDb();
const SOURCE = "a".repeat(32);
const PRICE = settledMicros("deepseek-chat", 1000, 200)!;

describe.skipIf(!hasTestDb)("EK2-02 d goal budget check", () => {
  waitOutMonthEnd();
  let db: ReturnType<typeof makeClient>; let seed: Seed; let userId: string; let extra: string[];
  let NOW: Date; let MONTH: Date; // of the test itself: the file may be loaded before the turn of a month and run after it
  beforeEach(async () => {
    NOW = new Date(); MONTH = new Date(Date.UTC(NOW.getUTCFullYear(), NOW.getUTCMonth(), 1));
    process.env.PROVIDER_SPEND_CAP = "true";
    db = makeClient(); seed = await seedTenant(db, "ek202d"); extra = []; userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "MEMBER" } });
    await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId } });
    await budget(10);
  });
  afterEach(async () => { delete process.env.PROVIDER_SPEND_CAP; await dropTenants(db, [seed.tenantId, ...extra]); await db.$disconnect(); });

  const budget = (monthlyBudgetUsd: unknown) => db.company.update({ where: { id: seed.companyId }, data: { config: { monthlyBudgetUsd } as never } });
  const call = () => `${SOURCE}.${randomUUID()}`;
  async function report(over: Record<string, unknown> = {}, by = userId, companyId = seed.companyId) {
    const { tenantTx } = await import("../../lib/db");
    const { recordUsageReport } = await import("../../lib/usage-report-store");
    const body = { version: "client-usage-report.v1", callId: call(), route: "tenant-key", provider: "DEEPSEEK", model: "deepseek-chat",
      inputTokens: 1000, outputTokens: 200, reportedAt: NOW.toISOString(), scope: { companyId }, ...over };
    const r = await runWithTenant(seed.tenantId, () => tenantTx(tx => recordUsageReport(tx, seed.tenantId, { userId: by, reach: "tenant" }, body)));
    expect(r.status).toBe("recorded");
    return body.callId as string;
  }
  const posture = (reported: Record<string, unknown> = {}, over: Record<string, unknown> = {}) => ({
    version: "budget-posture-v2", monthStart: MONTH.toISOString(), companyId: seed.companyId, source: SOURCE,
    company: { budgetUsd: 10, spentUsd: 0.5, unpricedCalls: 0 },
    participants: [{ agentId: "ag_1", provider: "DEEPSEEK", model: "deepseek-chat", route: "tenant-key", budgetUsd: null, spentUsd: 0.5, unpricedCalls: 0 }],
    reported: { calls: 1, costMicros: PRICE.toString(), unknownCostCalls: 0, ...reported }, ...over });
  async function check(raw: unknown, auth = { tenantId: seed.tenantId, userId }) {
    const { tenantTx } = await import("../../lib/db");
    const { budgetRefusal } = await import("../../modules/jobs/goal-budget-check");
    return runWithTenant(auth.tenantId, () => tenantTx(tx => budgetRefusal(tx, auth, raw)));
  }
  async function hold(companyId: string, state: "open" | "settled", amount: bigint, closedAt: Date | null, runId: string = randomUUID(),
      tenantId = seed.tenantId) {
    // A trigger opens holds only on a live claim; replica mode writes the finished rows this check reads.
    await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"), db.spendHold.create({ data: { tenantId, callId: randomUUID(), binding: randomUUID(), companyId, projectId: seed.pipelineId, agentId: "a",
      runId, stepId: "s", claimAt: NOW, model: "deepseek-chat", keySource: "tenant", payer: "tenant", maximum: amount,
      state, actual: state === "settled" ? amount : null, closedAt } })]);
  }

  it("supports a posture whose reports and budget equal the server's", async () => {
    await report();
    expect(await check(posture())).toBeNull();
  }, 30000);

  it("refuses without the spend ledger", async () => {
    await report();
    delete process.env.PROVIDER_SPEND_CAP;
    expect(await check(posture())).toBe("ledger-off");
  }, 30000);

  it("refuses every difference in the reports", async () => {
    expect(await check(posture({ calls: 0, costMicros: "0" }))).toBe("reports-mismatch"); // spent, but reported nothing
    await report();
    for (const wrong of [{ calls: 0, costMicros: "0" }, { calls: 2 }, { costMicros: (PRICE - 1n).toString() }, { costMicros: "0" }, { unknownCostCalls: 1 }])
      expect(await check(posture(wrong)), JSON.stringify(wrong)).toBe("reports-mismatch");
    expect(await check(posture({}, { source: "b".repeat(32) }))).toBe("reports-mismatch");
    // Reports of another source are not this daemon's.
    await report({ callId: `${"c".repeat(32)}.${randomUUID()}` });
    expect(await check(posture())).toBeNull();
    // One this daemon does not state.
    await report();
    expect(await check(posture())).toBe("reports-mismatch");
  }, 30000);

  it("does not let older reports stand for this month's spend", async () => {
    const callId = await report();
    await db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.usageReport.updateMany({ where: { tenantId: seed.tenantId, callId }, data: { receivedAt: new Date(MONTH.getTime() - 2 * 3_600_000) } })]);
    const line = (route: string, provider: string, spentUsd: number) => [{ agentId: "ag_1", provider, model: "m", route, budgetUsd: null, spentUsd, unpricedCalls: 0 }];
    expect(await check(posture())).toBe("reports-mismatch");
    // Spend of the company outside the goal's own agents counts too.
    expect(await check(posture({}, { participants: line("local", "OLLAMA", 0) }))).toBe("reports-mismatch");
    expect(await check(posture({}, { company: { budgetUsd: 10, spentUsd: 0, unpricedCalls: 0 }, participants: line("tenant-key", "DEEPSEEK", 1) }))).toBe("reports-mismatch");
    expect(await check(posture({}, { company: { budgetUsd: 10, spentUsd: 0, unpricedCalls: 0 }, participants: line("local", "OLLAMA", 0) }))).toBeNull();
  }, 30000);

  it("refuses reports of another person, company or route under the same source", async () => {
    const other = randomUUID();
    await db.user.create({ data: { id: other, tenantId: seed.tenantId, email: `${other}@example.invalid`, role: "MEMBER" } });
    await report({}, other);
    expect(await check(posture())).toBe("reports-mismatch");
    await report({ callId: `${"d".repeat(32)}.1`, route: "local", provider: "OLLAMA", model: "llama3" });
    // Stated exactly as stored (a local call has no cost), so only the route is wrong.
    const local = await db.usageReport.findFirstOrThrow({ where: { tenantId: seed.tenantId, route: "local" } });
    expect(await check(posture({ costMicros: (local.costMicros ?? 0n).toString(), unknownCostCalls: local.costMicros === null ? 1 : 0 }, { source: "d".repeat(32) }))).toBe("reports-mismatch");
    const second = await db.company.create({ data: { id: randomUUID(), tenantId: seed.tenantId, name: "Two", slug: `two-${randomUUID()}`, status: "ACTIVE" } });
    await report({ callId: `${"e".repeat(32)}.1` }, userId, second.id);
    expect(await check(posture({}, { source: "e".repeat(32), company: { budgetUsd: 10, spentUsd: 0, unpricedCalls: 0 },
      participants: [{ agentId: "ag_1", provider: "OLLAMA", model: "m", route: "local", budgetUsd: null, spentUsd: 0, unpricedCalls: 0 }] }))).toBe("reports-mismatch");
  }, 30000);

  it("refuses while any unknown-cost report is open and accepts once it is settled", async () => {
    const callId = await report({ inputTokens: null, outputTokens: null });
    const stated = posture({ costMicros: "0", unknownCostCalls: 1 });
    expect(await check(stated)).toBe("unknown-cost");
    const { tenantTx } = await import("../../lib/db");
    const { settleUsageReport } = await import("../../lib/usage-report-store");
    await runWithTenant(seed.tenantId, () => tenantTx(tx => settleUsageReport(tx, seed.tenantId, "admin", callId,
      { version: "usage-report-settlement.v1", costMicros: "100", reason: "read from the provider bill" })));
    expect(await check(stated)).toBeNull();
    // Someone else's open one in the same company counts too.
    await report({ callId: "someone-else", inputTokens: null, outputTokens: null });
    expect(await check(stated)).toBe("unknown-cost");
  }, 30000);

  it("refuses a budget that differs, cannot be read, or is missing on one side", async () => {
    await report();
    for (const stored of [9, 11, null]) { await budget(stored); expect(await check(posture()), String(stored)).toBe("budget-mismatch"); }
    expect(await check(posture({}, { company: { budgetUsd: null, spentUsd: 1, unpricedCalls: 3 } }))).toBeNull(); // none on both sides
    for (const stored of ["ten", "10", -1, {}]) { await budget(stored); expect(await check(posture()), JSON.stringify(stored)).toBe("budget-unreadable"); }
    await db.company.update({ where: { id: seed.companyId }, data: { config: [1] } });
    expect(await check(posture())).toBe("budget-unreadable");
  }, 30000);

  it("judges the company budget on the server's own total", async () => {
    await report();
    const runId = await seedRun(db, seed, "COMPLETED");
    await db.run.update({ where: { id: runId }, data: { costUsd: 9.5 } });
    expect(await check(posture())).toBeNull();
    await db.run.update({ where: { id: runId }, data: { costUsd: 10 } });
    expect(await check(posture())).toBe("budget-used");
    await db.run.update({ where: { id: runId }, data: { costUsd: 9.5 } });
    // The settled hold of the same run overlaps its cost; an open one is added at its worst case.
    await hold(seed.companyId, "settled", 9_500_000n, NOW, runId);
    expect(await check(posture())).toBeNull();
    await hold(seed.companyId, "open", 500_000n, null);
    expect(await check(posture())).toBe("budget-used");
  }, 30000);

  it("adds a hold settled this month for an older run, and reports alone can use the budget up", async () => {
    await report();
    await hold(seed.companyId, "settled", 10_000_000n, new Date(MONTH.getTime() - 1000));
    expect(await check(posture())).toBeNull(); // last month
    await hold(seed.companyId, "settled", 10_000_000n - PRICE, NOW);
    expect(await check(posture())).toBe("budget-used");
  }, 30000);

  it("counts client reports of every source against the budget", async () => {
    await report();
    const own = (budgetUsd: number) => posture({}, { company: { budgetUsd, spentUsd: 0, unpricedCalls: 0 } });
    await budget(1);
    expect(await check(own(1))).toBeNull();
    expect(settledMicros("deepseek-chat", 100_000_000, 200)!).toBeGreaterThan(1_000_000n);
    await report({ callId: "another-device", inputTokens: 100_000_000 });
    expect(await check(own(1))).toBe("budget-used");
  }, 30000);

  it("judges the tenant budget over every company", async () => {
    await report();
    await db.tenant.update({ where: { id: seed.tenantId }, data: { monthlyBudgetUsd: 1 } });
    expect(await check(posture())).toBeNull();
    const second = await db.company.create({ data: { id: randomUUID(), tenantId: seed.tenantId, name: "Two", slug: `two-${randomUUID()}`, status: "ACTIVE" } });
    await hold(second.id, "open", 1_000_000n, null);
    expect(await check(posture())).toBe("budget-used");
  }, 30000);

  it("counts a hold that settles during the check exactly once, in one snapshot (EK2-02 e)", async () => {
    const { tenantTx } = await import("../../lib/db");
    const { goalBudgetRefusal } = await import("../../modules/jobs/goal-budget-check");
    await report();
    // Another tenant's holds never count, open or settled.
    const other = await seedTenant(db, "ek202e-o"); extra.push(other.tenantId);
    await hold(other.companyId, "open", 50_000_000n, null, randomUUID(), other.tenantId);
    await hold(other.companyId, "settled", 50_000_000n, NOW, randomUUID(), other.tenantId);
    const runId = randomUUID();
    const amount = 6_000_000n; // once fits the 10 USD budget beside the report, twice does not
    await hold(seed.companyId, "open", amount, null, runId);
    const replica = (data: Record<string, unknown>) => db.$transaction([db.$executeRawUnsafe("SET LOCAL session_replication_role = replica"),
      db.spendHold.updateMany({ where: { tenantId: seed.tenantId, runId }, data })]);
    const settle = () => replica({ state: "settled", actual: amount, closedAt: new Date() });
    const reopen = () => replica({ state: "open", actual: null, closedAt: null });
    /** The check, with the hold settled by another connection after the open holds are read and before the settled ones. */
    const during = (isolation?: "ReadCommitted") => {
      let settled = false;
      const run = ((fn: (tx: object) => Promise<unknown>, options: Record<string, unknown>) => tenantTx(tx => fn(new Proxy(tx, {
        get(target, key) {
          const value = Reflect.get(target, key);
          if (key !== "spendHold") return value;
          return new Proxy(value, { get(delegate, method) {
            const f = Reflect.get(delegate, method);
            if (method !== "aggregate") return typeof f === "function" ? f.bind(delegate) : f;
            return async (args: { where: { state: string } }) => { if (args.where.state === "settled" && !settled) { settled = true; await settle(); } return f.call(delegate, args); };
          } });
        },
      })), isolation ? { ...options, isolationLevel: isolation } : options)) as never;
      return runWithTenant(seed.tenantId, async () => {
        const result = await goalBudgetRefusal({ tenantId: seed.tenantId, userId }, posture(), new Date(), run);
        expect(settled, "the hold settled during the check").toBe(true);
        return result;
      });
    };
    expect(await check(posture())).toBeNull();
    expect(await during()).toBeNull();
    expect(await check(posture())).toBeNull(); // settled now: counted once, as settled
    // Control: the same move read statement by statement counts the hold twice (the behaviour before EK2-02 e).
    await reopen();
    expect(await during("ReadCommitted")).toBe("budget-used");
    // The snapshot still counts every hold it sees: a second open hold uses the budget up.
    await reopen();
    await hold(seed.companyId, "open", amount, null);
    expect(await during()).toBe("budget-used");
  }, 30000);

  it("refuses a stranger, another tenant, and a company that is not active", async () => {
    await report();
    expect(await check(posture(), { tenantId: seed.tenantId, userId: "stranger" })).toBe("company");
    const other = await seedTenant(db, "ek202d-o"); extra.push(other.tenantId);
    expect(await check(posture(), { tenantId: other.tenantId, userId })).toBe("company");
    await db.company.update({ where: { id: seed.companyId }, data: { status: "PAUSED" } });
    expect(await check(posture())).toBe("company");
  }, 30000);
});
