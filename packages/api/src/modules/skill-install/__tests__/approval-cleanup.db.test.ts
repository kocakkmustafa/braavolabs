import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasRuntimeRoleDb, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";

bindEnvToTestDb();

// ENT-03 retention over the migration 20261231200000. Runs as the schema owner and, with TEST_RUNTIME_DATABASE_URL, as the
// restricted role aicos_app.
describe.skipIf(!hasTestDb)("skill install approval cleanup on the database", () => {
  let db: PrismaClient;
  let cleanup: typeof import("../approval-cleanup");
  let store: typeof import("../prisma-store").prismaSkillInstallStore;
  let lib: typeof import("../../../lib/db");
  let ctx: typeof import("../../../lib/tenant-context");
  const people: { tenantId: string; userId: string }[] = [];

  /** An approval that expired this long ago (negative: still open), written by the owner of the table. */
  async function approval(who: { tenantId: string; userId: string }, expiredAgo: string, spent = false): Promise<string> {
    const id = randomUUID();
    await db.$executeRaw`
      INSERT INTO skill_install_approvals (id, tenant_id, user_id, decision_digest, operation, skill_name, skill_version, sha256, issued_at, expires_at)
      SELECT ${id}, ${who.tenantId}, ${who.userId}, repeat('d', 64), 'install', 'weekly-report', '1.2.0', repeat('e', 64),
        e - interval '5 minutes', e FROM (SELECT clock_timestamp() - ${expiredAgo}::interval AS e) x`;
    if (spent) await db.$executeRaw`UPDATE skill_install_approvals SET consumed_at = issued_at WHERE id = ${id}`;
    return id;
  }
  const left = async (ids: string[]) =>
    (await db.skillInstallApproval.findMany({ where: { id: { in: ids } }, select: { id: true } })).map((r) => r.id).sort();

  beforeAll(async () => {
    db = makeClient();
    cleanup = await import("../approval-cleanup");
    ({ prismaSkillInstallStore: store } = await import("../prisma-store"));
    lib = await import("../../../lib/db");
    ctx = await import("../../../lib/tenant-context");
    for (const name of ["ent03ca", "ent03cb"]) {
      const { tenantId } = await seedTenant(db, name);
      const userId = randomUUID();
      await db.user.create({ data: { id: userId, tenantId, role: "OWNER", email: `${userId}@example.invalid` } });
      people.push({ tenantId, userId });
    }
  });

  afterAll(async () => {
    await dropTenants(db, people.map((p) => p.tenantId));
    await db.$disconnect();
  });

  it("deletes 31 days after the expiry, in every tenant, and keeps 29 days, open ones and the audit entries", async () => {
    const [a, b] = people;
    const old = [await approval(a, "31 days"), await approval(a, "31 days", true), await approval(b, "400 days"), await approval(b, "30 days 1 minute")];
    const kept = [await approval(a, "29 days"), await approval(b, "29 days", true), await approval(a, "29 days 23 hours 58 minutes"), await approval(b, "-4 minutes")];
    await db.activityLog.createMany({
      data: old.slice(0, 2).map((id) => ({
        tenantId: a.tenantId, actor: a.userId, action: "skill.install.approved", resource: "skill", details: { approvalId: id },
      })),
    });
    expect(await cleanup.deleteExpiredApprovals()).toBeGreaterThanOrEqual(old.length);
    expect(await left(old)).toEqual([]);
    expect(await left(kept)).toEqual([...kept].sort());
    expect(await db.activityLog.count({ where: { tenantId: a.tenantId, action: "skill.install.approved" } })).toBe(2);
    expect(await cleanup.deleteExpiredApprovals()).toBe(0);
  });

  it("clears more than one batch", async () => {
    const [a] = people;
    await db.$executeRaw`
      INSERT INTO skill_install_approvals (id, tenant_id, user_id, decision_digest, operation, skill_name, skill_version, sha256, issued_at, expires_at)
      SELECT gen_random_uuid()::text, ${a.tenantId}, ${a.userId}, repeat('d', 64), 'install', 'weekly-report', '1.2.0', repeat('e', 64),
        now() - interval '40 days', now() - interval '40 days' + interval '1 minute' FROM generate_series(1, ${cleanup.APPROVAL_CLEANUP_BATCH + 1}::int)`;
    expect(await cleanup.deleteExpiredApprovals()).toBeGreaterThan(cleanup.APPROVAL_CLEANUP_BATCH);
    expect(await db.skillInstallApproval.count({ where: { tenantId: a.tenantId, expiresAt: { lt: new Date(Date.now() - 39 * 86_400_000) } } })).toBe(0);
  });

  it("leaves a row that another transaction holds and takes it the next time", async () => {
    const held = await approval(people[0], "31 days");
    const free = await approval(people[0], "31 days");
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM skill_install_approvals WHERE id = ${held} FOR UPDATE`;
      await cleanup.deleteExpiredApprovals();
      expect(await left([held, free])).toEqual([held]);
    }, { timeout: 20_000 });
    await cleanup.deleteExpiredApprovals();
    expect(await left([held])).toEqual([]);
  });

  it("changes nothing for an approval in use: issued, cleaned around, spent once", async () => {
    const [who] = people;
    const row = {
      ...who, id: randomUUID(), decisionDigest: "a".repeat(64), operation: "install" as const,
      name: "weekly-report", version: "1.2.0", sha256: "b".repeat(64), ttlMs: 60_000,
    };
    const as = <T>(fn: () => Promise<T>) => ctx.runWithTenant(who.tenantId, async () => await fn());
    expect(await as(() => store.issue(row))).not.toBeNull();
    await cleanup.deleteExpiredApprovals();
    expect(await as(() => store.consume(row))).toBe(true);
    expect(await as(() => store.consume(row))).toBe(false);
  });

  it.skipIf(!hasRuntimeRoleDb)("aicos_app still cannot delete an expired approval itself", async () => {
    const [who] = people;
    const id = await approval(who, "31 days");
    const [{ role }] = await ctx.runWithTenant(who.tenantId, async () => await lib.tenantTx((tx) => tx.$queryRaw<{ role: string }[]>`SELECT current_user::text AS role`));
    expect(role).toBe("aicos_app");
    await expect(ctx.runWithTenant(who.tenantId, async () => await lib.tenantTx((tx) => tx.skillInstallApproval.delete({ where: { id } })))).rejects.toThrow(/definers only/);
    expect(await left([id])).toEqual([id]);
    await cleanup.deleteExpiredApprovals();
    expect(await left([id])).toEqual([]);
  });
});
