/**
 * YENI-43 — restore-time erasure re-application against REAL Postgres with row-level security.
 *
 * BRA-359 made `tenants` deletable only for the tenant bound to the session (nothing when unbound). Under the
 * restricted runtime role (`aicos_app`: NOBYPASSRLS, owns nothing) the re-application's DELETE FROM tenants would
 * therefore match 0 rows without an error, and an erased account would silently come back after a restore.
 *
 *   - with the schema-owner client (what the restore script uses: MIGRATE_DATABASE_URL) the matching tenant and user
 *     are deleted, expired tombstones are purged and unexpired ones stay (needs only TEST_DATABASE_URL);
 *   - on the restricted role the short delete is an ERROR, nothing is changed and the ledger merge is rolled back
 *     too (needs TEST_RUNTIME_DATABASE_URL as well; skipped without it, the CI aicos_app step sets both).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient } from "./db-harness";
import { seedDetached } from "./detached-fixture";

bindEnvToTestDb(); // DATABASE_URL = the restricted runtime role when configured, else the owner

type Mod = typeof import("../../modules/user/erasure-tombstones");
const now = new Date();
const expiresAt = new Date(now.getTime() + 37 * 86_400_000);

function fixture() {
  const suffix = randomUUID().slice(0, 8);
  return {
    erasedTenant: `y43-erased-${suffix}`, keptTenant: `y43-kept-${suffix}`,
    userInErasedTenant: `y43-u-in-erased-${suffix}`, erasedUser: `y43-u-erased-${suffix}`, keptUser: `y43-u-kept-${suffix}`,
  };
}

async function setup(f: ReturnType<typeof fixture>) {
  const { reapplyErasures, subjectHash } = (await import("../../modules/user/erasure-tombstones")) as Mod;
  const owner: PrismaClient = makeClient();
  const exists = async (table: "tenants" | "users", id: string) =>
    (await owner.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, id))[0]!.n === 1;
  const tombstoneExists = async (hash: string) =>
    (await owner.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM erasure_tombstones WHERE subject_hash = ${hash}`)[0]!.n === 1;
  const tombstone = (kind: string, hash: string, expires: Date) => owner.$executeRaw`
    INSERT INTO erasure_tombstones (subject_kind, subject_hash, erased_at, expires_at)
    VALUES (${kind}, ${hash}, ${new Date(Math.min(now.getTime(), expires.getTime() - 1000))}, ${expires}) ON CONFLICT (subject_kind, subject_hash) DO NOTHING`;
  for (const id of [f.erasedTenant, f.keptTenant]) {
    await owner.tenant.upsert({ where: { id }, update: {}, create: { id, name: `Y43 ${id}`, slug: id } });
  }
  for (const [id, tenantId] of [[f.userInErasedTenant, f.erasedTenant], [f.erasedUser, f.keptTenant], [f.keptUser, f.keptTenant]] as const) {
    await owner.user.upsert({ where: { id }, update: {}, create: { id, tenantId, email: `${id}@probe.invalid`, passwordHash: "test-only", name: "Y43", role: "OWNER" } });
  }
  await tombstone("tenant", subjectHash(f.erasedTenant), expiresAt);
  await tombstone("user", subjectHash(f.erasedUser), expiresAt);
  return { owner, reapplyErasures, subjectHash, exists, tombstoneExists, tombstone };
}

(hasTestDb ? describe : describe.skip)("erasure re-application — owner connection (real PostgreSQL)", () => {
  const f = fixture();
  const expiredHash = randomUUID().replace(/-/g, "").repeat(2), freshHash = randomUUID().replace(/-/g, "").repeat(2);
  let h: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => { h = await setup(f); });
  afterAll(async () => {
    if (!h) return;
    await h.owner.$executeRaw`DELETE FROM erasure_tombstones WHERE subject_hash IN
      (${h.subjectHash(f.erasedTenant)}, ${h.subjectHash(f.erasedUser)}, ${expiredHash}, ${freshHash})`;
    await dropTenants(h.owner, [f.erasedTenant, f.keptTenant]);
    await h.owner.$disconnect();
  });

  it("deletes the matching tenant (cascading its user) and the matching user, and nothing else", async (t) => {
    // Restored rows that no foreign key ties to the tenant or its user must go as well.
    const company = (id: string) => ({ tenantId: id, companyId: id, pipelineId: id });
    const detached = await seedDetached(h.owner, company(f.erasedTenant), f.erasedUser, company(f.keptTenant));
    t.onTestFinished(() => detached.drop());
    const neighbours = await detached.neighbours();
    // The backup may still hold a subscription as running: the order to end it is written again, for the erased tenant only.
    const [customer, kept] = [`cus_${f.erasedTenant}`, `cus_${f.keptTenant}`];
    await h.owner.tenant.update({ where: { id: f.erasedTenant }, data: { stripeCustomerId: customer, stripeSubscriptionId: "sub_y43" } });
    await h.owner.tenant.update({ where: { id: f.keptTenant }, data: { stripeCustomerId: kept } });
    t.onTestFinished(async () => { await h.owner.subscriptionEnd.deleteMany({ where: { stripeCustomerId: customer } }); });
    const result = await h.reapplyErasures({ now, client: h.owner });
    expect(result.tenantsDeleted).toBeGreaterThanOrEqual(1);
    expect(result.usersDeleted).toBeGreaterThanOrEqual(1);
    expect(await detached.left()).toEqual(detached.erased);
    expect(await detached.neighbours()).toEqual(neighbours);
    expect(await h.owner.subscriptionEnd.findMany({ where: { stripeCustomerId: { in: [customer, kept] } } }))
      .toMatchObject([{ tenantId: f.erasedTenant, stripeCustomerId: customer, stripeSubscriptionId: "sub_y43" }]);
    expect(await h.exists("tenants", f.erasedTenant)).toBe(false);
    expect(await h.exists("users", f.userInErasedTenant)).toBe(false);
    expect(await h.exists("users", f.erasedUser)).toBe(false);
    expect(await h.exists("tenants", f.keptTenant)).toBe(true);
    expect(await h.exists("users", f.keptUser)).toBe(true);
  });

  it("is idempotent: a second run over the same tombstones deletes nothing and does not fail", async () => {
    await expect(h.reapplyErasures({ now, client: h.owner })).resolves.toMatchObject({ tenantsDeleted: 0, usersDeleted: 0 });
  });

  it("purges only expired tombstones and counts them; unexpired ones stay", async () => {
    await h.tombstone("user", expiredHash, new Date(now.getTime() - 86_400_000));
    await h.tombstone("user", freshHash, expiresAt);
    const result = await h.reapplyErasures({ now, client: h.owner });
    expect(result.tombstonesPurged).toBe(1);
    expect(await h.tombstoneExists(expiredHash)).toBe(false);
    expect(await h.tombstoneExists(freshHash)).toBe(true);
    expect(await h.tombstoneExists(h.subjectHash(f.erasedTenant))).toBe(true);
  });
});

(hasRuntimeRoleDb ? describe : describe.skip)("erasure re-application — restricted runtime role (real PostgreSQL)", () => {
  const f = fixture();
  const ledgerOnlyId = `y43-ledger-only-${randomUUID().slice(0, 8)}`;
  let h: Awaited<ReturnType<typeof setup>>;
  beforeAll(async () => { h = await setup(f); });
  afterAll(async () => {
    if (!h) return;
    await h.owner.$executeRaw`DELETE FROM erasure_tombstones WHERE subject_hash IN
      (${h.subjectHash(f.erasedTenant)}, ${h.subjectHash(f.erasedUser)}, ${h.subjectHash(ledgerOnlyId)})`;
    await dropTenants(h.owner, [f.erasedTenant, f.keptTenant]);
    await h.owner.$disconnect();
  });

  it("fails loudly instead of silently deleting 0 rows, changes nothing and rolls the ledger merge back", async () => {
    const ledger = [{ kind: "user" as const, hash: h.subjectHash(ledgerOnlyId), erasedAt: now, expiresAt }];
    await expect(h.reapplyErasures({ now, ledger })).rejects.toThrow(/deleted 0 of \d+ matching tenants/);
    expect(await h.exists("tenants", f.erasedTenant)).toBe(true);
    expect(await h.exists("users", f.userInErasedTenant)).toBe(true);
    expect(await h.exists("users", f.erasedUser)).toBe(true);
    expect(await h.tombstoneExists(h.subjectHash(ledgerOnlyId))).toBe(false); // merge rolled back with the failure
  });
});
