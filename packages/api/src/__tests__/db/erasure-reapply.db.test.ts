/**
 * YENI-43 — restore-time erasure re-application against REAL Postgres with row-level security.
 *
 * BRA-359 made `tenants` deletable only for the tenant bound to the session (nothing when unbound). Under the
 * restricted runtime role (`aicos_app`: NOBYPASSRLS, owns nothing) the re-application's DELETE FROM tenants would
 * therefore match 0 rows without an error, and an erased account would silently come back after a restore.
 *
 *   - with the schema-owner client (what the restore script uses: MIGRATE_DATABASE_URL) the matching tenant and user are deleted;
 *   - on the restricted role the short delete is an ERROR and nothing is changed (no silent 0).
 *
 * Needs BOTH TEST_DATABASE_URL (schema owner: seeding, assertions, the owner client) and TEST_RUNTIME_DATABASE_URL
 * (restricted role: the code under test). Skips otherwise; the CI aicos_app step sets both (see app-role.db.test.ts).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, makeClient } from "./db-harness";

bindEnvToTestDb(); // DATABASE_URL = the restricted runtime role

const d = hasRuntimeRoleDb ? describe : describe.skip;

d("erasure re-application — real PostgreSQL, restricted runtime role vs owner connection", () => {
  let owner: PrismaClient;
  let reapplyErasures: typeof import("../../modules/user/erasure-tombstones").reapplyErasures;
  let subjectHash: typeof import("../../modules/user/erasure-tombstones").subjectHash;
  const suffix = randomUUID().slice(0, 8);
  const erasedTenant = `y43-erased-${suffix}`, keptTenant = `y43-kept-${suffix}`;
  const userInErasedTenant = `y43-u-in-erased-${suffix}`, erasedUser = `y43-u-erased-${suffix}`, keptUser = `y43-u-kept-${suffix}`;
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 37 * 86_400_000);

  const exists = async (table: "tenants" | "users", id: string) =>
    (await owner.$queryRawUnsafe<Array<{ n: number }>>(`SELECT count(*)::int AS n FROM ${table} WHERE id = $1`, id))[0]!.n === 1;

  async function seed(): Promise<void> {
    for (const id of [erasedTenant, keptTenant]) {
      await owner.tenant.upsert({ where: { id }, update: {}, create: { id, name: `Y43 ${id}`, slug: id } });
    }
    for (const [id, tenantId] of [[userInErasedTenant, erasedTenant], [erasedUser, keptTenant], [keptUser, keptTenant]] as const) {
      await owner.user.upsert({ where: { id }, update: {}, create: { id, tenantId, email: `${id}@probe.invalid`, passwordHash: "test-only", name: "Y43", role: "OWNER" } });
    }
    for (const [kind, id] of [["tenant", erasedTenant], ["user", erasedUser]] as const) {
      await owner.$executeRaw`INSERT INTO erasure_tombstones (subject_kind, subject_hash, erased_at, expires_at)
        VALUES (${kind}, ${subjectHash(id)}, ${now}, ${expiresAt}) ON CONFLICT (subject_kind, subject_hash) DO NOTHING`;
    }
  }

  beforeAll(async () => {
    ({ reapplyErasures, subjectHash } = await import("../../modules/user/erasure-tombstones"));
    owner = makeClient();
    await seed();
  });
  afterAll(async () => {
    if (!owner) return;
    await owner.$executeRaw`DELETE FROM erasure_tombstones WHERE subject_hash IN (${subjectHash(erasedTenant)}, ${subjectHash(erasedUser)})`;
    await dropTenants(owner, [erasedTenant, keptTenant]);
    await owner.$disconnect();
  });

  it("the restricted runtime role fails loudly instead of silently deleting 0 rows, and changes nothing", async () => {
    await expect(reapplyErasures({ now })).rejects.toThrow(/deleted 0 of \d+ matching tenants/);
    expect(await exists("tenants", erasedTenant)).toBe(true);
    expect(await exists("users", userInErasedTenant)).toBe(true);
    expect(await exists("users", erasedUser)).toBe(true);
  });

  it("with the schema-owner client it deletes the matching tenant (cascading its user) and the matching user, and nothing else", async () => {
    const result = await reapplyErasures({ now, client: owner });
    expect(result.tenantsDeleted).toBeGreaterThanOrEqual(1);
    expect(result.usersDeleted).toBeGreaterThanOrEqual(1);
    expect(await exists("tenants", erasedTenant)).toBe(false);
    expect(await exists("users", userInErasedTenant)).toBe(false);
    expect(await exists("users", erasedUser)).toBe(false);
    expect(await exists("tenants", keptTenant)).toBe(true);
    expect(await exists("users", keptUser)).toBe(true);
  });

  it("is idempotent: a second run over the same tombstones deletes nothing and does not fail", async () => {
    await expect(reapplyErasures({ now, client: owner })).resolves.toMatchObject({ tenantsDeleted: 0, usersDeleted: 0 });
  });
});
