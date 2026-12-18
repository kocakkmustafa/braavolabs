import { readFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";

bindEnvToTestDb();

it.skipIf(!hasTestDb)("counts concurrent and sequential installs once per tenant, keeping company records and rating eligibility", async () => {
  const { installTemplate, rateTemplate } = await import("../templates.service");
  const owner = makeClient();
  const id = randomUUID();
  const tenants: string[] = [];
  try {
    for (const label of ["first", "second"]) tenants.push((await seedTenant(owner, label)).tenantId);
    const [first, second] = tenants;
    await owner.companyTemplate.create({ data: {
      id, slug: id, name: "Test", vendor: "Test", description: "Test", visibility: "PUBLIC", isApproved: true,
      snapshot: { name: "Test", description: null, primitives: [], agents: [], pipelines: [] },
    } });
    const install = (tenant: string) => runWithTenant(tenant, () =>
      installTemplate(id, tenant, {}, undefined, { role: "OWNER" }));
    const count = async () => (await owner.companyTemplate.findUniqueOrThrow({ where: { id } })).installCount;
    const copies = await Promise.all([install(first), install(first)]);
    expect(copies[0].companyId).not.toBe(copies[1].companyId);
    expect(await count()).toBe(1);
    await install(first);
    expect(await count()).toBe(1);
    const rate = () => runWithTenant(second, () => rateTemplate(id, second, 4));
    await expect(rate()).rejects.toMatchObject({ statusCode: 403 });
    await install(second);
    expect(await count()).toBe(2);
    expect(await owner.templateInstall.count({ where: { templateId: id } })).toBe(4);
    await rate();
    await rate();
    expect(await owner.templateRating.count({ where: { templateId: id } })).toBe(1);
  } finally {
    await owner.companyTemplate.deleteMany({ where: { id } });
    await dropTenants(owner, tenants);
    await owner.$disconnect();
  }
}, 20000);

// The migration is global. Shadow both tables inside a private transaction so
// parallel DB suites cannot have their counts changed or their writes blocked.
it.skipIf(!hasTestDb)("rebuilds only verified rankings and is idempotent across templates", async () => {
  const owner = makeClient();
  const sql = readFileSync(join(__dirname,
    "../../../../../db/prisma/migrations/20261218071000_template_receipt_counts/migration.sql"), "utf8");
  const body = sql.split("BEGIN ISOLATION LEVEL READ COMMITTED;")[1].split("COMMIT;")[0];
  const statements = body.replace(/--[^\n]*/g, "").split(";").map(s => s.trim()).filter(Boolean);
  try {
    await owner.$transaction(async tx => {
      await tx.$executeRaw`SET LOCAL search_path = pg_temp`;
      await tx.$executeRaw`CREATE TEMP TABLE company_templates (id text PRIMARY KEY, install_count integer) ON COMMIT DROP`;
      await tx.$executeRaw`CREATE TEMP TABLE template_installs (template_id text, tenant_id text, installed_company_id text) ON COMMIT DROP`;
      await tx.$executeRaw`INSERT INTO company_templates VALUES ('over',9), ('under',0), ('empty',6), ('correct',1)`;
      await tx.$executeRaw`INSERT INTO template_installs VALUES
        ('over','a','one'), ('over','a','two'), ('over','b',NULL), ('over','b',NULL),
        ('under','a','three'), ('correct','a','four')`;
      for (const expectedChanges of [3, 0]) {
        let changed = -1;
        for (const statement of statements) changed = await tx.$executeRawUnsafe(statement);
        expect(changed).toBe(expectedChanges);
        expect(await tx.$queryRaw`SELECT * FROM company_templates ORDER BY id`).toEqual([
          { id: "correct", install_count: 1 }, { id: "empty", install_count: 0 },
          { id: "over", install_count: 2 }, { id: "under", install_count: 1 },
        ]);
        expect(await tx.$queryRaw`SELECT count(*)::int AS n FROM template_installs`).toEqual([{ n: 6 }]);
      }
    }, { isolationLevel: "ReadCommitted" });
  } finally {
    await owner.$disconnect();
  }
});
