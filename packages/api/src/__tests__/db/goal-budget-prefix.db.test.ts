// EK2-02: the goal review's reads by call id prefix are byte ranges. They must find exactly the rows
// that start with the prefix, and use the two prefix indexes of schema batch 4 as the runtime role.
// Synthetic rows only.
import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";
import { runWithTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const LAST = "\u{10FFFF}";
/** The audit log's resource id is free text: every kind of prefix is tried there. */
const PREFIXES = ["a%", "a_", "a\\", "a\\%", "%", "_", "\\", "é", "aé", "ı", "İ", "ß", "é", "日本", "😀", "a\u007f", "a߿", "a퟿", "a￿",
  LAST, `a${LAST}`, `a${LAST}${LAST}`, `é${LAST}`, "a.", "a", "A", "-", " "];
/** Ids around every prefix: itself, longer, its neighbours in bytes and in a linguistic order, and what LIKE would take for a match. */
const IDS = [...PREFIXES.flatMap(p => [p, `${p}.1`, `${p}${LAST}`, `${p} z`, p.toUpperCase(), `x${p}`]),
  "b", "ab", "a/", "a-1", "a1", "aa%", "a\\%b", "a\\b", "z", "f", "ê", "e", "é/", "日", "日本語", "😁", "a", "a\u{10000}", "a\u{10FFFE}", "B", "~", "0"];
/** Call ids are held to [A-Za-z0-9_:.-] by a check constraint; `_` is the one pattern sign among them. */
const CALL_PREFIXES = ["a", "A", "a_", "_", "a.", "a:", "a-", "z", "Z", "9"];
const CALL_IDS = [...new Set([...CALL_PREFIXES.flatMap(p => [p, `${p}1`, `${p}.1`, `${p}_`, `${p}zz`, `x${p}`]), "ab", "b", "B", "0", "aZ", "Az"])];
const LOG_IDS = [...new Set([...IDS, ...CALL_IDS])];
const PLAN_SOURCE = "c".repeat(32);
const SINCE = new Date("2026-01-01T00:00:00.000Z");
/** Reports ending in 1 are of unknown cost. */
const cost = (callId: string) => (callId.endsWith("1") ? null : BigInt(callId.length));
/** The read before this change. Prisma leaves pattern signs in the prefix to the caller, so they are escaped here. */
const like = (prefix: string) => ({ startsWith: prefix.replace(/[\\%_]/g, "\\$&") });

describe.skipIf(!hasTestDb)("EK2-02 reads by call id prefix", () => {
  let db: ReturnType<typeof makeClient>; let seed: Seed; let other: Seed;
  const row = (tenantId: string, companyId: string, callId: string) => ({ tenantId, callId, binding: "b", companyId, route: "tenant-key",
    provider: "DEEPSEEK", model: "m", costMicros: cost(callId), reportedAt: SINCE });
  const audit = (tenantId: string, callId: string, actor = "u", action = "usage.report.record", resource = "usage-report") =>
    ({ tenantId, actor, action, resource, details: { companyId: seed.companyId }, resourceId: `usage-report:${callId}` });
  const load = () => import("../../modules/jobs/goal-budget-check");
  async function inTenant<T>(fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
    const { tenantTx } = await import("../../lib/db");
    return runWithTenant(seed.tenantId, () => tenantTx(tx => fn(tx), { timeout: 50_000 }));
  }

  beforeAll(async () => {
    db = makeClient(); seed = await seedTenant(db, "ek202x"); other = await seedTenant(db, "ek202x-o");
    // 60 other daemons of the tenant, so that reading all of them costs more than one prefix.
    const filler = Array.from({ length: 3000 }, (_, i) => `${(i % 60).toString(16).padStart(32, "0")}.${i}`);
    const plan = Array.from({ length: 5 }, (_, i) => `${PLAN_SOURCE}.${i}`);
    await db.usageReport.createMany({ data: [...CALL_IDS, ...filler, ...plan].map(id => row(seed.tenantId, seed.companyId, id)) });
    await db.activityLog.createMany({ data: [...LOG_IDS, ...filler, ...plan].map(id => audit(seed.tenantId, id)) });
    // One prefix over two companies and two routes.
    await db.usageReport.createMany({ data: [row(seed.tenantId, seed.companyId, "mix.a"), row(seed.tenantId, seed.companyId, "mix.b"),
      { ...row(seed.tenantId, seed.companyId, "mix.c"), route: "local" }, row(seed.tenantId, "elsewhere", "mix.d")] });
    // Never counted: another tenant, another person, another action, another resource.
    await db.usageReport.createMany({ data: CALL_IDS.map(id => row(other.tenantId, other.companyId, id)) });
    await db.activityLog.createMany({ data: LOG_IDS.flatMap(id => [audit(other.tenantId, id), audit(seed.tenantId, id, "someone"),
      audit(seed.tenantId, id, "u", "usage.report.settle"), audit(seed.tenantId, id, "u", "usage.report.record", "other")]) });
    // The planner must know this tenant, as it does after autovacuum; else it expects one row and any index will do.
    await db.$executeRaw`ANALYZE usage_reports, activity_log`;
  }, 60000);
  afterAll(async () => { await dropTenants(db, [seed.tenantId, other.tenantId]); await db.$disconnect(); });

  it("finds exactly the reports that start with the prefix, and adds them up as before", async () => {
    const { reportGroupsSql, reportsSinceSql } = await load();
    await inTenant(async tx => {
      for (const prefix of CALL_PREFIXES) {
        const mine = CALL_IDS.filter(id => id.startsWith(prefix));
        const known = mine.map(cost).filter(c => c !== null);
        expect(mine.length, prefix).toBeGreaterThan(known.length);
        const now = await tx.$queryRaw(reportGroupsSql(seed.tenantId, prefix));
        expect(now, prefix).toEqual([{ companyId: seed.companyId, route: "tenant-key", calls: BigInt(mine.length), known: BigInt(known.length),
          costMicros: String(known.reduce((a, b) => a + b, 0n)) }]);
        const before = await tx.usageReport.groupBy({ by: ["companyId", "route"], where: { tenantId: seed.tenantId, callId: like(prefix) },
          _count: { _all: true, costMicros: true }, _sum: { costMicros: true } });
        expect(now, prefix).toEqual(before.map(g => ({ companyId: g.companyId, route: g.route, calls: BigInt(g._count._all),
          known: BigInt(g._count.costMicros), costMicros: String(g._sum.costMicros) })));
        expect(await tx.$queryRaw(reportsSinceSql(seed.tenantId, seed.companyId, SINCE, prefix)), prefix).toEqual([{ n: BigInt(mine.length) }]);
      }
      const mixed = await tx.$queryRaw<{ companyId: string; route: string; calls: bigint }[]>(reportGroupsSql(seed.tenantId, "mix."));
      expect(mixed.map(g => `${g.companyId} ${g.route} ${g.calls}`).sort()).toEqual([`${seed.companyId} local 1`, `${seed.companyId} tenant-key 2`, "elsewhere tenant-key 1"].sort());
      // Only reports of unknown cost: the sum is zero, not null.
      expect(await tx.$queryRaw(reportGroupsSql(seed.tenantId, "a_1"))).toEqual([{ companyId: seed.companyId, route: "tenant-key", calls: 1n, known: 0n, costMicros: "0" }]);
    });
  }, 60000);

  it("finds exactly the audit rows that start with the prefix, whatever it holds", async () => {
    const { reportAuditSql, prefixRange } = await load();
    await inTenant(async tx => {
      for (const prefix of PREFIXES) {
        const label = JSON.stringify(prefix);
        const { from, end } = prefixRange(`usage-report:${prefix}`);
        const expected = LOG_IDS.filter(id => id.startsWith(prefix)).map(id => `usage-report:${id}`).sort();
        expect(expected.length, label).toBeGreaterThan(0);
        const rows = await tx.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT resource_id AS id FROM activity_log WHERE tenant_id = ${seed.tenantId}
          AND actor = 'u' AND action = 'usage.report.record' AND resource = 'usage-report' AND resource_id ~>=~ ${from} AND resource_id ~<~ ${end}`);
        expect(rows.map(r => r.id).sort(), label).toEqual(expected);
        const before = await tx.activityLog.findMany({ where: { tenantId: seed.tenantId, actor: "u", action: "usage.report.record",
          resource: "usage-report", resourceId: like(`usage-report:${prefix}`) }, select: { resourceId: true } });
        expect(before.map(r => r.resourceId).sort(), label).toEqual(expected);
        expect(await tx.$queryRaw(reportAuditSql(seed.tenantId, "u", prefix)), label).toEqual([{ n: BigInt(expected.length) }]);
      }
    });
  }, 60000);

  it("keeps the other conditions of the reads", async () => {
    const { reportGroupsSql, reportsSinceSql, reportAuditSql } = await load();
    await inTenant(async tx => {
      const future = new Date(Date.now() + 3_600_000);
      expect(await tx.$queryRaw(reportsSinceSql(seed.tenantId, seed.companyId, future, "a"))).toEqual([{ n: 0n }]);
      expect(await tx.$queryRaw(reportsSinceSql(seed.tenantId, other.companyId, SINCE, "a"))).toEqual([{ n: 0n }]);
      expect(await tx.$queryRaw(reportAuditSql(seed.tenantId, "nobody", "a"))).toEqual([{ n: 0n }]);
      expect(await tx.$queryRaw(reportGroupsSql(randomUUID(), "a"))).toEqual([]);
    });
  }, 30000);

  it("starts the window at the same instant in every session time zone", async () => {
    const { reportsSinceSql } = await load();
    // The database's own clock dates every report.
    const at = (await db.usageReport.create({ data: row(seed.tenantId, seed.companyId, "zone.1") })).receivedAt.getTime();
    for (const zone of ["UTC", "Europe/Istanbul", "America/Los_Angeles"]) await inTenant(async tx => {
      await tx.$queryRaw`SELECT set_config('TimeZone', ${zone}, true)`;
      expect(await tx.$queryRaw`SHOW timezone`).toEqual([{ TimeZone: zone }]);
      for (const [shift, n] of [[-1, 1n], [0, 1n], [1, 0n]] as const)
        expect(await tx.$queryRaw(reportsSinceSql(seed.tenantId, seed.companyId, new Date(at + shift), "zone.")), `${zone} ${shift}`).toEqual([{ n }]);
    });
  }, 30000);

  it("reads through the two prefix indexes, bounded by the range", async () => {
    const { reportGroupsSql, reportAuditSql } = await load();
    await inTenant(async tx => {
      // This asks what the indexes CAN serve, not what is cheapest on a small test table.
      await tx.$executeRaw`SET LOCAL enable_seqscan = off`;
      const plan = async (sql: Prisma.Sql) => (await tx.$queryRaw<Record<string, string>[]>(Prisma.sql`EXPLAIN ${sql}`)).map(r => r["QUERY PLAN"]).join("\n");
      const groups = await plan(reportGroupsSql(seed.tenantId, `${PLAN_SOURCE}.`));
      expect(groups).toContain("usage_reports_tenant_call_prefix_idx");
      expect(groups).toMatch(/Index Cond: .*call_id ~>=~ .*call_id ~<~ /);
      const log = await plan(reportAuditSql(seed.tenantId, "u", `${PLAN_SOURCE}.`));
      expect(log).toContain("activity_log_usage_report_prefix_idx");
      expect(log).toMatch(/Index Cond: .*resource_id ~>=~ .*resource_id ~<~ /);
      // A member's own page of reports (usage-report-store.ts) goes through the same index and never scans the reports.
      const { ownCallIdsSql, REPORT_ACTION } = await import("../../lib/usage-report-store");
      const page = ownCallIdsSql(seed.tenantId, seed.companyId, "u", PLAN_SOURCE);
      expect(page.sql).toContain(`l.action = '${REPORT_ACTION.record}'`);
      expect(await tx.$queryRaw(page)).toHaveLength(5);
      const ownPage = await plan(page);
      expect(ownPage).toContain("activity_log_usage_report_prefix_idx");
      expect(ownPage).toMatch(/Index Cond: .*resource_id ~>=~ .*resource_id ~<~ /);
      expect(ownPage).not.toContain("usage_reports");
      expect(await tx.$queryRaw(ownCallIdsSql(seed.tenantId, other.companyId, "u", PLAN_SOURCE))).toEqual([]);
      // Control, the read before: under row-level security LIKE stays a filter over the tenant's rows.
      if (hasRuntimeRoleDb) {
        const old = await plan(Prisma.sql`SELECT count(*) FROM usage_reports WHERE tenant_id = ${seed.tenantId} AND call_id LIKE ${`${PLAN_SOURCE}.%`}`);
        expect(old).toMatch(/Filter: .*call_id ~~ /);
        expect(old).not.toMatch(/Index Cond: .*call_id/);
      }
    });
  }, 30000);
});
