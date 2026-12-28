/**
 * BRA-112 phase 2: the schema belongs to the ordinary role `aicos_owner` (packages/db/scripts/rls-owner.sql) and its tenant tables
 * are forced (rls-force.sql). What the connection of that owner sees and changes, with `app.rls_fail_closed` on.
 *
 * Not a *.db.test.ts: in the ordinary database runs the schema belongs to the superuser. CI step "Row security for the owner".
 *   TEST_DATABASE_URL           the superuser, seeds only
 *   TEST_RUNTIME_DATABASE_URL   aicos_app
 *   TEST_OWNER_DATABASE_URL     aicos_owner, with `options=-c app.rls_fail_closed=on`, without a system scope
 *   REQUIRE_RLS_OWNER=1         a missing variable is a failure, not a skip
 */
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { Seed } from "./db-harness";

const required = process.env.REQUIRE_RLS_OWNER === "1";
const ownerUrl = process.env.TEST_OWNER_DATABASE_URL ?? "";
const harness = required ? await import("./db-harness") : null;
if (required) {
  it("is configured", () => {
    expect(harness?.hasRuntimeRoleDb).toBe(true);
    expect(ownerUrl).toMatch(/aicos_owner/);
    expect(ownerUrl).not.toMatch(/system_scope/);
  });
  harness!.bindEnvToTestDb();
}

describe.skipIf(!harness?.hasRuntimeRoleDb || !ownerUrl)("row security for the owner of the schema", () => {
  const { dropTenants, makeClient, seedTenant } = harness ?? ({} as typeof import("./db-harness"));
  let root: PrismaClient;
  let owner: PrismaClient;
  let a: Seed;
  let b: Seed;
  const both = () => ({ where: { tenantId: { in: [a.tenantId, b.tenantId] } }, select: { tenantId: true } });

  beforeAll(async () => {
    root = makeClient();
    owner = new PrismaClient({ datasources: { db: { url: ownerUrl } } });
    a = await seedTenant(root, "owner-a");
    b = await seedTenant(root, "owner-b");
  });
  afterAll(async () => {
    await dropTenants(root, [a, b].filter(Boolean).map((s) => s.tenantId));
    await owner.$disconnect();
    await root.$disconnect();
  });

  it("is an ordinary role that owns every table and every definer function, and every table behind the switch is forced", async () => {
    const [role] = await owner.$queryRaw<Array<{ name: string; special: boolean }>>`
      SELECT rolname::text AS name, rolsuper OR rolbypassrls AS special FROM pg_roles WHERE rolname = current_user`;
    expect(role).toEqual({ name: "aicos_owner", special: false });
    const foreign = await owner.$queryRaw<Array<{ name: string }>>`
      SELECT relname::text AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') AND relowner <> 'aicos_owner'::regrole
      UNION ALL SELECT proname::text FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND prosecdef AND proowner <> 'aicos_owner'::regrole`;
    expect(foreign).toEqual([]);
    const loose = await owner.$queryRaw<Array<{ name: string }>>`
      SELECT c.relname::text AS name FROM pg_class c WHERE c.relnamespace = 'public'::regnamespace AND NOT c.relforcerowsecurity
        AND EXISTS (SELECT 1 FROM pg_policies p WHERE p.schemaname = 'public' AND p.tablename = c.relname AND strpos(p.qual, 'rls_open()') > 0)`;
    expect(loose).toEqual([]);
  });

  it("sees and changes nothing without a tenant, and only its own rows with one", async () => {
    expect(await owner.company.findMany(both())).toEqual([]);
    expect((await owner.company.updateMany({ where: both().where, data: { name: "x" } })).count).toBe(0);
    const bound = await owner.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.tenant_id', ${a.tenantId}, true)`;
      return { seen: await tx.company.findMany(both()), changed: (await tx.company.updateMany({ where: both().where, data: { description: "own" } })).count };
    });
    expect(bound).toEqual({ seen: [{ tenantId: a.tenantId }], changed: 1 });
  });

  it("a migration that declares system scope reaches every row, and its new table is open to the runtime role", async () => {
    const table = `rls_owner_probe_${randomUUID().slice(0, 8)}`;
    const runtime = new PrismaClient({ datasources: { db: { url: process.env.TEST_RUNTIME_DATABASE_URL! } } });
    const scoped = new PrismaClient({ datasources: { db: { url: `${ownerUrl}%20-c%20app.system_scope%3Don` } } });
    try {
      await scoped.$executeRawUnsafe(`CREATE TABLE ${table} AS SELECT id, tenant_id FROM companies`);
      expect(await runtime.$queryRawUnsafe<unknown[]>(`SELECT id FROM ${table} WHERE tenant_id IN ($1, $2)`, a.tenantId, b.tenantId)).toHaveLength(2);
    } finally {
      await scoped.$executeRawUnsafe(`DROP TABLE IF EXISTS ${table}`);
      await scoped.$disconnect();
      await runtime.$disconnect();
    }
  });

  it("a retained record stays retained and the permission counter moves, also when nothing was declared", async () => {
    await root.$executeRaw`INSERT INTO webhook_credentials (tenant_id, company_id, kind, slot, sealed, set_by)
      VALUES (${a.tenantId}, ${a.companyId}, 'intake_source', 'probe', ${randomUUID()}, 'test')`;
    const kept = () => root.$queryRaw<unknown[]>`SELECT id FROM webhook_credentials WHERE tenant_id = ${a.tenantId}`;
    await expect(owner.$executeRaw`DELETE FROM webhook_credentials WHERE tenant_id = ${a.tenantId}`).rejects.toThrow(/retained ledger row/);
    expect(await kept()).toHaveLength(1);

    await root.$executeRaw`INSERT INTO permission_policy_epochs (tenant_id, epoch, updated_at) VALUES (${a.tenantId}, 1, now()) ON CONFLICT DO NOTHING`;
    const epoch = async () => (await root.$queryRaw<Array<{ epoch: bigint }>>`
      SELECT epoch FROM permission_policy_epochs WHERE tenant_id = ${a.tenantId}`)[0]!.epoch;
    const before = await epoch();
    await root.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('app.rls_fail_closed', 'on', true), set_config('app.system_scope', '', true)`;
      await tx.agent.create({ data: { companyId: a.companyId, name: "probe", role: "probe", systemPrompt: "" } });
    });
    expect(await epoch()).toBeGreaterThan(before);
  });

  it("the erasures that are applied again after a restore reach the person also over this connection", async () => {
    const { reapplyErasures, subjectHash } = await import("../../modules/user/erasure-tombstones");
    const id = `owner-erased-${randomUUID()}`;
    await root.user.create({ data: { id, tenantId: a.tenantId, email: `${id}@example.invalid`, name: "Erased", role: "OWNER" } });
    const now = new Date();
    const hash = subjectHash(id);
    try {
      const result = await reapplyErasures({ now, client: owner, ledger: [{ kind: "user", hash, erasedAt: now, expiresAt: new Date(now.getTime() + 86_400_000) }] });
      expect(await root.user.count({ where: { id } })).toBe(0);
      expect(result.usersDeleted).toBe(1);
    } finally {
      await root.$executeRaw`DELETE FROM erasure_tombstones WHERE subject_hash = ${hash}`;
    }
  });
});
