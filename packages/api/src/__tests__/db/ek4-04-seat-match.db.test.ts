// EK4-04 (BRA-376): the seat/term/past-entitlement read runs on one RLS-bound
// transaction. Seeds as the schema owner; the code under test runs as the
// restricted runtime role when TEST_RUNTIME_DATABASE_URL is set. Synthetic rows
// only, no provider call, no write by the code under test.
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("EK4-04 Team seat entitlement read (Postgres)", () => {
  let db: PrismaClient;
  let seats: typeof import("../../modules/team-seats/entitlement-match");
  let context: typeof import("../../lib/tenant-context");
  let dbModule: typeof import("../../lib/db");
  const tenants: string[] = [];
  const day = 86_400_000;

  beforeAll(async () => {
    db = makeClient();
    seats = await import("../../modules/team-seats/entitlement-match");
    context = await import("../../lib/tenant-context");
    dbModule = await import("../../lib/db");
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function tenant(plan: "PRO" | "MANUAL_REVIEW" | "INDIVIDUAL") {
    const id = randomUUID();
    tenants.push(id);
    await db.tenant.create({ data: { id, name: "EK4-04", slug: id, plan } });
    return id;
  }
  async function event(tenantId: string, type: string, offsetMs: number, planTier: string | null = "TEAM") {
    await db.entitlementEvent.create({ data: {
      tenantId, source: "stripe", streamId: `sub_${tenantId}`, sourceEventId: randomUUID(),
      sourceTimestamp: new Date(Date.now() - day + offsetMs), type, planTier,
      expiresAt: planTier ? new Date(Date.now() + 10 * day) : null, autoRenew: true,
    } });
  }
  const read = (tenantId: string, capacity = 1) =>
    context.runWithTenant(tenantId, () => seats.readSeatEntitlement(tenantId, { capacity, assigned: ["a", "b"] }));

  it("matches seats to the tenant's own ledger term and ignores another tenant's history", async () => {
    const mine = await tenant("MANUAL_REVIEW");
    const other = await tenant("MANUAL_REVIEW");
    await event(mine, "purchase", 0);
    await event(other, "purchase", 0);
    await event(other, "revoke", 1000, null);
    const m = await read(mine);
    expect(m).toMatchObject({ state: "team-active", active: ["a"], suspended: ["b"], past: { streams: 1, endedStreams: 0 } });
    expect(m.term?.streamId).toBe(`sub_${mine}`);
    expect(await read(other)).toMatchObject({ state: "not-team", active: [], past: { streams: 1, endedStreams: 1 } });
  });

  it("falls back to the legacy plan only without ledger history", async () => {
    const legacy = await tenant("PRO");
    expect(await read(legacy, 2)).toMatchObject({
      state: "team-legacy", term: null, canAssign: false, active: ["a", "b"], past: { legacyPlanMapped: true },
    });
  });

  it("refuses a read outside the tenant's own context", async () => {
    const mine = await tenant("PRO");
    const other = await tenant("PRO");
    await expect(context.runWithTenant(other, () =>
      seats.readSeatEntitlement(mine, { capacity: 1, assigned: [] }))).rejects.toThrow(/context/);
    await expect(seats.readSeatEntitlement(mine, { capacity: 1, assigned: [] })).rejects.toThrow(/context/);
    await expect(context.runWithoutTenant("ek4-04 test", () =>
      seats.readSeatEntitlement(mine, { capacity: 1, assigned: [] }))).rejects.toThrow(/context/);
  });

  it("writes nothing", async () => {
    const mine = await tenant("PRO");
    await event(mine, "purchase", 0);
    const before = await db.tenant.findUniqueOrThrow({ where: { id: mine } });
    await read(mine);
    const after = await db.tenant.findUniqueOrThrow({ where: { id: mine } });
    expect(after.plan).toBe("PRO");
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect(await db.entitlementEvent.count({ where: { tenantId: mine } })).toBe(1);
  });

  // Under the restricted role, row-level security itself hides another tenant's
  // ledger on the same RLS-bound transaction the reader uses (no where clause here).
  it.skipIf(!hasRuntimeRoleDb)("RLS hides another tenant's ledger from aicos_app", async () => {
    const mine = await tenant("MANUAL_REVIEW");
    const other = await tenant("MANUAL_REVIEW");
    await event(mine, "purchase", 0);
    await event(other, "purchase", 0);
    const seen = await context.runWithTenant(other, () =>
      dbModule.tenantTx(tx => tx.entitlementEvent.findMany({ select: { tenantId: true } })));
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every(r => r.tenantId === other)).toBe(true);
  });
});
