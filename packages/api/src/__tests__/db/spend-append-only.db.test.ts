/**
 * Spend records, and the record of a run's admission under its budget, are append-only in the database itself
 * (20261228010000_spend_records_append_only, 20261230010200_run_budget_append_only), for the schema owner and
 * for the runtime role. The lawful ways stay open: a correction as a new row, deletion of the tenant (account deletion and the
 * re-application of an erasure after a restore), deletion of a run with its costs per model. That such a table cannot be emptied
 * is shown in packages/db/tests/rls/00_catalog.test.sql: TRUNCATE locks tables that other test files work on at the same time.
 */
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, TEST_RUNTIME_DB_URL, type Seed } from "./db-harness";

bindEnvToTestDb();

const CHANGED = /spend records are append-only/;
const RETAINED = /retained ledger row/;
/** Every action the platform writes for money that was, or may have been, spent, and run.budget. */
const SPEND = ["tool.spend", "tool.spend.result", "tool.spend.adjust", "model.spend", "model.hold.open", "model.hold.cancelled", "model.cost.unknown",
  "model.receipt.tokens", "mcp.cost.unrecorded", "mcp.cost.unpriced", "mcp.cost.over_estimate", "budget.overrun",
  "session.hold.reserve", "session.hold.settle", "session.hold.cancel", "session.hold.settled-worst-case", "session.hold.reported",
  "session.hold.superseded", "session.call.cost-unknown", "budget.session.overrun", "usage.report.record", "usage.report.settle",
  "usage.report.bound", "usage.report.correct", "usage.report.refused", "model.endpoint.call",
  "model.hold.identity-mismatch", "model.hold.settled-worst-case", "run_step.lost_claim", "run.budget"];
/** Look alike, are none: they stay as free as before. */
const OTHER = ["tool.spendx", "model.costly", "Tool.spend", "x.tool.spend", "billing.refunded", "company.budget.update", "session.holder", "usage.reported", "budget.agent.warn", "run.budgets", "run.budgeted", "run_step.lost_claims", "run_step.started"];

describe.skipIf(!hasTestDb)("spend records are append-only in the database", () => {
  let owner: PrismaClient;
  let clients: Array<{ who: string; db: PrismaClient }>;
  const seeds: Seed[] = [];

  beforeAll(async () => {
    owner = makeClient();
    clients = [{ who: "owner", db: owner }];
    if (TEST_RUNTIME_DB_URL) clients.push({ who: "runtime role", db: new PrismaClient({ datasources: { db: { url: TEST_RUNTIME_DB_URL } } }) });
  });
  afterAll(async () => {
    await dropTenants(owner, seeds.map((s) => s.tenantId));
    for (const { db } of clients) await db.$disconnect();
  });

  async function fresh() {
    const s = await seedTenant(owner, "append");
    seeds.push(s);
    const runId = await seedRun(owner, s, "RUNNING", "RUNNING");
    return { ...s, runId };
  }
  const add = (db: PrismaClient, t: { tenantId: string; runId: string }, action: string) => db.activityLog.create({
    data: { tenantId: t.tenantId, actor: "system", action, resource: "run", resourceId: t.runId, details: { estimatedMicros: 1000 } } });
  const left = (tenantId: string) => owner.activityLog.count({ where: { tenantId } });

  it("refuses every change and every deletion of each kind of spend record, and takes a correction as a new row", async () => {
    const t = await fresh();
    for (const { who, db } of clients) for (const action of SPEND) {
      const row = await add(db, t, action);
      const say = `${who} ${action}`;
      for (const set of ["actor = 'x'", "details = '{}'", "created_at = now()", "action = 'x.other'", "resource_id = 'x'", "id = id"]) {
        await expect(db.$executeRawUnsafe(`UPDATE activity_log SET ${set} WHERE id = $1`, row.id), `${say} ${set}`).rejects.toThrow(CHANGED);
      }
      await expect(db.activityLog.updateMany({ where: { tenantId: t.tenantId, id: row.id }, data: { details: {} } }), say).rejects.toThrow(CHANGED);
      await expect(db.activityLog.deleteMany({ where: { tenantId: t.tenantId } }), say).rejects.toThrow(RETAINED);
      await expect(db.$executeRawUnsafe("DELETE FROM activity_log WHERE id = $1", row.id), say).rejects.toThrow(RETAINED);
      await expect(db.$executeRawUnsafe(`INSERT INTO activity_log (id, tenant_id, actor, action, resource) VALUES ($1, $2, 'x', $3, 'run')
        ON CONFLICT (id) DO UPDATE SET actor = 'changed'`, row.id, t.tenantId, action), say).rejects.toThrow(CHANGED);
      expect(await owner.activityLog.findUniqueOrThrow({ where: { id: row.id } })).toEqual(row);
      await add(db, t, action);
    }
    expect(await left(t.tenantId)).toBe(clients.length * SPEND.length * 2);
  }, 120_000);

  it("lets no other row become a spend record, and leaves other rows as free as before", async () => {
    const t = await fresh();
    for (const { db } of clients) for (const action of OTHER) {
      const row = await add(db, t, action);
      for (const spend of SPEND) await expect(db.activityLog.update({ where: { id: row.id }, data: { action: spend } }), spend).rejects.toThrow(CHANGED);
      await db.activityLog.update({ where: { id: row.id }, data: { actor: "changed" } });
      await db.activityLog.delete({ where: { id: row.id } });
    }
    expect(await left(t.tenantId)).toBe(0);
  });

  it("keeps the cost per model while its run exists; the amount may grow, the run takes it along", async () => {
    for (const { db } of clients) {
      const t = await fresh();
      const cost = await owner.runModelCost.create({ data: { tenantId: t.tenantId, runId: t.runId, model: "m", costUsd: "0.5" } });
      await expect(db.runModelCost.deleteMany({ where: { tenantId: t.tenantId } })).rejects.toThrow(RETAINED);
      await expect(db.runModelCost.update({ where: { id: cost.id }, data: { costUsd: "0.4" } })).rejects.toThrow(/invalid model cost/);
      await db.runModelCost.update({ where: { id: cost.id }, data: { costUsd: "0.6" } });
      await db.run.delete({ where: { id: t.runId } });
      expect(await owner.runModelCost.count({ where: { runId: t.runId } })).toBe(0);
    }
  });

  it("holds the closed reservations and the client's reports the same way", async () => {
    const t = await fresh();
    const key = { tenantId: t.tenantId, callId: randomUUID() };
    await owner.spendSessionHold.create({ data: { ...key, binding: "b", sessionKind: "research", sessionId: "s", model: "m", keySource: "tenant", payer: "tenant", maximum: 5n, state: "open" } });
    await owner.spendSessionHold.update({ where: { tenantId_callId: key }, data: { state: "settled", actual: 3n, closedAt: new Date() } });
    await owner.usageReport.create({ data: { ...key, binding: "b", companyId: t.companyId, route: "tenant-key", provider: "p", model: "m", costMicros: 7n, reportedAt: new Date() } });
    // The runtime role sees these two tables only under its tenant.
    for (const { db } of clients) for (const sql of ["UPDATE spend_session_holds SET actual = 1", "DELETE FROM spend_session_holds",
      "UPDATE usage_reports SET cost_micros = 1", "DELETE FROM usage_reports"]) {
      await expect(db.$transaction([db.$executeRaw`SELECT set_config('app.tenant_id', ${t.tenantId}, true)`,
        db.$executeRawUnsafe(`${sql} WHERE tenant_id = $1`, t.tenantId)]), sql).rejects.toThrow();
    }
    expect(await owner.spendSessionHold.findUniqueOrThrow({ where: { tenantId_callId: key } })).toMatchObject({ actual: 3n });
    expect(await owner.usageReport.findUniqueOrThrow({ where: { tenantId_callId: key } })).toMatchObject({ costMicros: 7n });
  });

  it("deletes them with their tenant, on the production path and after a restore, and leaves the neighbour's", async () => {
    const { prisma } = await import("../../lib/db");
    const { runWithTenant } = await import("../../lib/tenant-context");
    const { reapplyErasures, subjectHash } = await import("../../modules/user/erasure-tombstones");
    const [a, b, neighbour] = [await fresh(), await fresh(), await fresh()];
    for (const t of [a, b, neighbour]) {
      for (const action of SPEND) await add(owner, t, action);
      await owner.runModelCost.create({ data: { tenantId: t.tenantId, runId: t.runId, model: "m", costUsd: "0.5" } });
    }
    await runWithTenant(a.tenantId, async () => { await prisma.tenant.delete({ where: { id: a.tenantId } }); });
    const now = new Date();
    const hash = subjectHash(b.tenantId);
    const again = reapplyErasures({ ledger: [{ kind: "tenant", hash, erasedAt: now, expiresAt: new Date(now.getTime() + 86_400_000) }] });
    // The re-application belongs to the schema owner; the runtime role is told so and changes nothing.
    if (TEST_RUNTIME_DB_URL) {
      await expect(again).rejects.toThrow(/schema-owner connection/);
      expect(await left(b.tenantId)).toBe(SPEND.length);
      await owner.tenant.delete({ where: { id: b.tenantId } });
    } else expect((await again).tenantsDeleted).toBe(1);
    await owner.$executeRaw`DELETE FROM erasure_tombstones WHERE subject_hash = ${hash}`;
    expect([await left(a.tenantId), await left(b.tenantId), await left(neighbour.tenantId)]).toEqual([0, 0, SPEND.length]);
    expect(await owner.runModelCost.count({ where: { tenantId: { in: [a.tenantId, b.tenantId, neighbour.tenantId] } } })).toBe(1);
  });

  it("does not open for a tenant whose deletion was taken back in the same transaction", async () => {
    const t = await fresh();
    const row = await add(owner, t, "tool.spend");
    await expect(owner.$transaction(async (tx) => {
      await tx.$executeRawUnsafe("SAVEPOINT s1");
      await tx.$executeRawUnsafe("DELETE FROM tenants WHERE id = $1", t.tenantId);
      await tx.$executeRawUnsafe("ROLLBACK TO SAVEPOINT s1");
      await tx.$executeRawUnsafe("DELETE FROM activity_log WHERE id = $1", row.id);
    })).rejects.toThrow(RETAINED);
    expect(await left(t.tenantId)).toBe(1);
  });
});
