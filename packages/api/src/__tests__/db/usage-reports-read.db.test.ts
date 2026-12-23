// EK2-08: reading stored usage reports back, with the settled cost, through the
// production Prisma client (runtime role when TEST_RUNTIME_DATABASE_URL is set).
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";
import { runWithTenant } from "../../lib/tenant-context";
import type { Reporter } from "../../lib/usage-report-store";

bindEnvToTestDb();
const SOURCE = `r1.${"a".repeat(32)}`;
const ADMIN: Reporter = { userId: "admin", reach: "tenant" };
const own = (userId: string): Reporter => ({ userId, reach: "own" });

async function store<T>(tenantId: string, work: (tx: never, lib: typeof import("../../lib/usage-report-store")) => Promise<T>): Promise<T> {
  const { tenantTx } = await import("../../lib/db");
  const lib = await import("../../lib/usage-report-store");
  return runWithTenant(tenantId, () => tenantTx(tx => work(tx as never, lib)));
}
async function record(seed: Seed, callId: string, by: Reporter = ADMIN, extra: Record<string, unknown> = {}, scope: Record<string, unknown> = {}) {
  const result = await store(seed.tenantId, (tx, lib) => lib.recordUsageReport(tx, seed.tenantId, by, {
    version: "client-usage-report.v1", callId, route: "tenant-key", provider: "DEEPSEEK", model: "deepseek-chat",
    inputTokens: 1000, outputTokens: 200, reportedAt: "2026-12-21T09:00:00.000Z",
    scope: { companyId: seed.companyId, projectId: seed.pipelineId, ...scope }, ...extra }));
  expect(result.status).toBe("recorded");
}
const read = (tenantId: string, by: Reporter, query: unknown) =>
  store(tenantId, (tx, lib) => lib.readUsageReports(tx, tenantId, by, query));
const ids = (r: Awaited<ReturnType<typeof read>>) => r.status === "ok" ? r.reports.map(x => x.callId) : r.status;
async function member(db: ReturnType<typeof makeClient>, seed: Seed) {
  const userId = randomUUID();
  await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: `${userId}@example.invalid`, role: "MEMBER" } });
  const m = await db.companyMember.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, userId } });
  return { userId, membershipId: m.id };
}

describe.skipIf(!hasTestDb)("EK2-08 reads back what is stored", () => {
  it("gives an administrator a source, a run or a call with the cost the ledger counts", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "ek208-a");
    const b = await seedTenant(db, "ek208-b");
    try {
      const run = await seedRun(db, a, "RUNNING");
      const { settledMicros } = await import("../../modules/spend-cap/route-policy");
      const unpriced = { model: "deepseek-v9-preview" };
      await record(a, `${SOURCE}.1`, ADMIN, {}, { runId: run });
      await record(a, `${SOURCE}.2`, ADMIN, unpriced);
      await record(a, `${SOURCE}.3`, ADMIN, unpriced);
      await record(a, `${SOURCE}x.4`);
      await store(a.tenantId, (tx, lib) => lib.settleUsageReport(tx, a.tenantId, "admin", `${SOURCE}.2`,
        { version: "usage-report-settlement.v1", costMicros: "77", reason: "read from the provider bill" }));
      const q = { companyId: a.companyId };
      expect(await read(a.tenantId, ADMIN, { ...q, source: SOURCE })).toMatchObject({ status: "ok", next: null, reports: [
        { callId: `${SOURCE}.1`, runId: run, route: "tenant-key", provider: "DEEPSEEK", model: "deepseek-chat", inputTokens: "1000",
          outputTokens: "200", costMicros: settledMicros("deepseek-chat", 1000, 200)!.toString(), costSource: "priced" },
        { callId: `${SOURCE}.2`, costMicros: "77", costSource: "settled" },
        { callId: `${SOURCE}.3`, costMicros: null, costSource: null }] });
      expect(ids(await read(a.tenantId, ADMIN, { ...q, runId: run }))).toEqual([`${SOURCE}.1`]);
      expect(ids(await read(a.tenantId, ADMIN, { ...q, callId: `${SOURCE}x.4` }))).toEqual([`${SOURCE}x.4`]);
      expect(ids(await read(a.tenantId, ADMIN, { ...q, source: "nobody-has-this-source" }))).toEqual([]);
      // Another tenant from both sides, and a second company of the same tenant.
      expect(ids(await read(b.tenantId, ADMIN, { ...q, source: SOURCE }))).toBe("unknown-scope");
      expect(ids(await read(b.tenantId, ADMIN, { companyId: b.companyId, source: SOURCE }))).toEqual([]);
      const other = await db.company.create({ data: { tenantId: a.tenantId, name: "Other", slug: `o-${a.tenantId.slice(0, 8)}`, status: "ACTIVE" } });
      expect(ids(await read(a.tenantId, ADMIN, { companyId: other.id, source: SOURCE }))).toEqual([]);
      for (const bad of [q, { ...q, source: SOURCE, runId: run }, { ...q, source: "short" }, { ...q, source: "aaaaaaaaaaaaaaaaa_" },
        { source: SOURCE }, { ...q, source: SOURCE, extra: "1" }, { ...q, source: [SOURCE] }, { ...q, runId: "a\0b" }, { companyId: "a\0b", source: SOURCE }])
        expect(ids(await read(a.tenantId, ADMIN, bad))).toBe("invalid");
    } finally { await dropTenants(db, [a.tenantId, b.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("pages through more than one page without a gap or a repeat", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "ek208-p");
    try {
      const all = Array.from({ length: 205 }, (_, i) => `${SOURCE}.${String(i).padStart(4, "0")}`);
      await db.usageReport.createMany({ data: all.map(callId => ({ tenantId: a.tenantId, callId, binding: "x", companyId: a.companyId,
        route: "tenant-key", provider: "DEEPSEEK", model: "deepseek-chat", costMicros: 1n, reportedAt: new Date() })) });
      const seen: string[] = [];
      const sizes: number[] = [];
      for (let after: string | undefined; ;) {
        const page = await read(a.tenantId, ADMIN, { companyId: a.companyId, source: SOURCE, ...(after ? { after } : {}) });
        if (page.status !== "ok") throw new Error(page.status);
        seen.push(...page.reports.map(r => r.callId));
        sizes.push(page.reports.length);
        if (!page.next) break;
        after = page.next;
      }
      expect(sizes).toEqual([100, 100, 5]);
      expect(seen).toEqual(all);
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("shows a member only their own reports and their own run, and nothing after leaving", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "ek208-m");
    try {
      const me = await member(db, a);
      const peer = await member(db, a);
      const mine = await seedRun(db, a, "RUNNING");
      await db.run.update({ where: { id: mine }, data: { ownerUserId: me.userId } });
      await record(a, `${SOURCE}.1`, own(me.userId), {}, { runId: mine });
      const q = { companyId: a.companyId };
      expect(ids(await read(a.tenantId, own(me.userId), { ...q, source: SOURCE }))).toEqual([`${SOURCE}.1`]);
      expect(ids(await read(a.tenantId, own(me.userId), { ...q, callId: `${SOURCE}.1` }))).toEqual([`${SOURCE}.1`]);
      // Somebody else's reports and none give the same answer: by source, by call and by run.
      const none = { status: "ok", reports: [], next: null };
      for (const by of [{ source: SOURCE }, { source: "nobody-has-this-source" }, { callId: `${SOURCE}.1` }, { callId: "nobody-has-this-call" }])
        expect(await read(a.tenantId, own(peer.userId), { ...q, ...by })).toEqual(none);
      for (const runId of [mine, randomUUID()])
        expect(await read(a.tenantId, own(peer.userId), { ...q, runId })).toEqual({ status: "unknown-scope" });
      // A foreign report under the same source is not told either; the owner of a run sees all of its reports.
      await record(a, `${SOURCE}.2`, ADMIN, {}, { runId: mine });
      expect(await read(a.tenantId, own(me.userId), { ...q, source: SOURCE })).toMatchObject({ next: null, reports: [{ callId: `${SOURCE}.1` }] });
      expect(await read(a.tenantId, own(me.userId), { ...q, callId: `${SOURCE}.2` })).toEqual(none);
      expect(ids(await read(a.tenantId, own(me.userId), { ...q, runId: mine }))).toEqual([`${SOURCE}.1`, `${SOURCE}.2`]);
      await db.companyMember.delete({ where: { id: me.membershipId } });
      for (const by of [{ callId: `${SOURCE}.1` }, { runId: mine }])
        expect(ids(await read(a.tenantId, own(me.userId), { ...q, ...by }))).toBe("unknown-scope");
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);

  it("pages a member's own reports across more than a page of somebody else's", async () => {
    const db = makeClient();
    const a = await seedTenant(db, "ek208-f");
    try {
      const me = await member(db, a);
      const all = Array.from({ length: 460 }, (_, i) => `${SOURCE}.${String(i).padStart(4, "0")}`);
      // 0 to 209 are foreign, 210 to 329 mine, after that every second one is mine.
      const mine = all.filter((_, i) => i >= 210 && (i < 330 || i % 2 === 0));
      await db.usageReport.createMany({ data: all.map(callId => ({ tenantId: a.tenantId, callId, binding: "x", companyId: a.companyId,
        route: "tenant-key", provider: "DEEPSEEK", model: "deepseek-chat", costMicros: 1n, reportedAt: new Date() })) });
      await db.activityLog.createMany({ data: all.map(callId => ({ tenantId: a.tenantId, actor: mine.includes(callId) ? me.userId : "peer",
        action: "usage.report.record", resource: "usage-report", details: { companyId: a.companyId }, resourceId: `usage-report:${callId}` })) });
      const seen: string[][] = [];
      for (let after: string | undefined; ;) {
        const page = await read(a.tenantId, own(me.userId), { companyId: a.companyId, source: SOURCE, ...(after ? { after } : {}) });
        if (page.status !== "ok") throw new Error(page.status);
        seen.push(page.reports.map(r => r.callId));
        if (!page.next) break;
        expect(page.next).toBe(page.reports.at(-1)!.callId); // never the id of a foreign report
        after = page.next;
      }
      expect(seen.map(p => p.length)).toEqual([100, 85]);
      expect(seen.flat()).toEqual(mine);
    } finally { await dropTenants(db, [a.tenantId]); await db.$disconnect(); }
  }, 30000);
});
