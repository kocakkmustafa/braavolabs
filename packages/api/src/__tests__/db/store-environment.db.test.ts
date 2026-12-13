/**
 * BRA-253 — store environment (production | sandbox | test | other) on a REAL Postgres.
 * Skips unless TEST_DATABASE_URL is set (see db-harness.ts); the migration must be applied.
 *
 * What this proves against the real schema:
 *  - the two new columns exist as nullable TEXT with no default;
 *  - a sandbox purchase still grants the plan (Orchestration decision b) and is MARKED on its ledger event;
 *  - an event without environment information, and every row written before the columns existed, stays NULL;
 *  - a redelivery of the same event with a different environment never changes the stored mark;
 *  - the subscription copy is filled only where NULL and a stored value is never overwritten.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;

d("store environment (real Postgres)", () => {
  let db: PrismaClient;
  const tenants: string[] = [];
  let ledger: typeof import("../../modules/billing/entitlement-ledger.service");
  let mapping: typeof import("../../modules/billing/entitlement-mapping");
  let write: typeof import("../../modules/billing/iap/store-environment-write");
  let tenantContext: typeof import("../../lib/tenant-context");
  const record = (tenantId: string, event: Omit<Parameters<typeof ledger.recordEntitlementEvent>[0], "tenantId">) =>
    tenantContext.runWithTenant(tenantId, () => ledger.recordEntitlementEvent({ tenantId, ...event }));

  const FUTURE = new Date(Date.now() + 30 * 86_400_000);
  const receipt = (originalTransactionId: string, storeEnvironment?: "production" | "sandbox" | "test" | "other") => ({
    originalTransactionId,
    status: "active" as const,
    startedAt: new Date(),
    expiresAt: FUTURE,
    autoRenew: true,
    ...(storeEnvironment ? { storeEnvironment } : {}),
  });

  async function freeTenant(label: string): Promise<string> {
    const id = randomUUID();
    await db.tenant.create({ data: { id, name: `T-${label}`, slug: `t-${label}-${id.slice(0, 8)}`, plan: "FREE" } });
    tenants.push(id);
    return id;
  }
  const planOf = async (id: string) => (await db.tenant.findUniqueOrThrow({ where: { id } })).plan;
  const envOfEvents = async (tenantId: string) =>
    (await db.$queryRaw<{ store_environment: string | null }[]>`SELECT store_environment FROM entitlement_events WHERE tenant_id = ${tenantId} ORDER BY created_at`)
      .map((r) => r.store_environment);

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    ledger = await import("../../modules/billing/entitlement-ledger.service");
    mapping = await import("../../modules/billing/entitlement-mapping");
    write = await import("../../modules/billing/iap/store-environment-write");
    tenantContext = await import("../../lib/tenant-context");
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  it("both tables have a nullable TEXT store_environment column with no default", async () => {
    const cols = await db.$queryRaw<{ table_name: string; data_type: string; is_nullable: string; column_default: string | null }[]>`
      SELECT table_name, data_type, is_nullable, column_default FROM information_schema.columns
      WHERE column_name = 'store_environment' AND table_name IN ('mobile_subscriptions', 'entitlement_events') ORDER BY table_name`;
    expect(cols).toEqual([
      { table_name: "entitlement_events", data_type: "text", is_nullable: "YES", column_default: null },
      { table_name: "mobile_subscriptions", data_type: "text", is_nullable: "YES", column_default: null },
    ]);
  });

  it("a sandbox purchase still grants the plan AND is marked sandbox on its event (decision b)", async () => {
    const tenantId = await freeTenant("sandbox");
    const plan = await record(tenantId, mapping.mapIapVerify("apple", receipt("tx-sandbox", "sandbox"), "INDIVIDUAL"));
    expect(plan).toBe("INDIVIDUAL");
    expect(await planOf(tenantId)).toBe("INDIVIDUAL");
    expect(await envOfEvents(tenantId)).toEqual(["sandbox"]);
  });

  it("a production purchase grants the same plan and is marked production", async () => {
    const tenantId = await freeTenant("production");
    await record(tenantId, mapping.mapIapVerify("apple", receipt("tx-production", "production"), "INDIVIDUAL"));
    expect(await planOf(tenantId)).toBe("INDIVIDUAL");
    expect(await envOfEvents(tenantId)).toEqual(["production"]);
  });

  it("an event without environment information is stored as NULL, never guessed; the plan is the same", async () => {
    const tenantId = await freeTenant("unknown");
    await record(tenantId, mapping.mapIapVerify("apple", receipt("tx-unknown"), "INDIVIDUAL"));
    expect(await planOf(tenantId)).toBe("INDIVIDUAL");
    expect(await envOfEvents(tenantId)).toEqual([null]);
  });

  it("a row written the OLD way (column not named in the INSERT) is NULL and its tenant plan is untouched by new events elsewhere", async () => {
    const tenantId = await freeTenant("legacy");
    await db.$executeRaw`
      INSERT INTO entitlement_events (id, tenant_id, source, stream_id, source_event_id, source_timestamp, type, plan_tier, expires_at, auto_renew)
      VALUES (${randomUUID()}, ${tenantId}, 'apple', 'apple:legacy', ${"legacy-" + randomUUID()}, now(), 'purchase', 'INDIVIDUAL', ${FUTURE}, true)`;
    expect(await envOfEvents(tenantId)).toEqual([null]);
    // an unrelated tenant's sandbox event changes nothing here
    const other = await freeTenant("legacy-other");
    await record(other, mapping.mapIapVerify("apple", receipt("tx-other", "sandbox"), "INDIVIDUAL"));
    expect(await envOfEvents(tenantId)).toEqual([null]);
  });

  it("a redelivery of the same event with a DIFFERENT environment keeps the first mark and does not duplicate the event", async () => {
    const tenantId = await freeTenant("redelivery");
    const first = mapping.mapAppleNotify(
      { notificationUUID: `n-${randomUUID()}`, signedDate: new Date(), productId: "p" },
      receipt("tx-redelivery", "sandbox"), "INDIVIDUAL",
    );
    await record(tenantId, first);
    await record(tenantId, { ...first, storeEnvironment: "production" });
    expect(await envOfEvents(tenantId)).toEqual(["sandbox"]);
  });

  it("the subscription copy is filled only where NULL and a stored value is never overwritten", async () => {
    const tenantId = await freeTenant("subscription");
    const sub = (id: string, env: string | null) =>
      db.$executeRaw`
        INSERT INTO mobile_subscriptions (id, tenant_id, provider, product_id, original_transaction_id, status, plan_tier, started_at, expires_at, auto_renew, last_verified_at, created_at, updated_at, store_environment)
        VALUES (${id}, ${tenantId}, 'apple', 'p', ${"otx-" + id}, 'active', 'INDIVIDUAL', now(), ${FUTURE}, true, now(), now(), now(), ${env})`;
    const idNull = randomUUID(), idProd = randomUUID(), idLegacy = randomUUID();
    await sub(idNull, null);
    await sub(idProd, "production");
    await db.$executeRaw`
      INSERT INTO mobile_subscriptions (id, tenant_id, provider, product_id, original_transaction_id, status, plan_tier, started_at, expires_at, auto_renew, last_verified_at, created_at, updated_at)
      VALUES (${idLegacy}, ${tenantId}, 'apple', 'p', ${"otx-" + idLegacy}, 'active', 'INDIVIDUAL', now(), ${FUTURE}, true, now(), now(), now())`;
    const read = async (id: string) =>
      (await db.$queryRaw<{ store_environment: string | null }[]>`SELECT store_environment FROM mobile_subscriptions WHERE id = ${id}`)[0]!.store_environment;
    expect(await read(idLegacy)).toBeNull();

    await write.stampStoreEnvironment(db, { id: idNull, tenantId }, "sandbox");
    await write.stampStoreEnvironment(db, { id: idProd, tenantId }, "sandbox");
    await write.stampStoreEnvironment(db, { id: idLegacy, tenantId }, undefined);
    expect(await read(idNull)).toBe("sandbox");
    expect(await read(idProd)).toBe("production"); // not overwritten
    expect(await read(idLegacy)).toBeNull();       // nothing known: stays NULL
    // a second stamp with another value does not flip a filled row
    await write.stampStoreEnvironment(db, { id: idNull, tenantId }, "production");
    expect(await read(idNull)).toBe("sandbox");
    // the tenant guard holds: another tenant's id does not match
    await write.stampStoreEnvironment(db, { id: idLegacy, tenantId: randomUUID() }, "test");
    expect(await read(idLegacy)).toBeNull();
  });
});
