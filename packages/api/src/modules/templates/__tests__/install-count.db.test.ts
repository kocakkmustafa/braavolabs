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
