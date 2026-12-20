import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";

bindEnvToTestDb();

// BRA-532 (SOH-11): a host grant is pinned to the real membership row version.
it.skipIf(!hasTestDb)("binds trusted selection to current membership and drops it on revocation", async t => {
  vi.stubEnv("KNOWLEDGE_SELECTION", "true");
  const { createKnowledgeSelection } = await import("../knowledge-selection");
  const { prisma } = await import("../../../lib/db");
  const db = makeClient();
  const tenants: string[] = [];
  t.onTestFinished(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), prisma.$disconnect()]);
  });
  const { tenantId, companyId } = await seedTenant(db, "selection");
  tenants.push(tenantId);
  const foreign = await seedTenant(db, "selection-foreign");
  tenants.push(foreign.tenantId);
  const userId = randomUUID();
  const auth = { tenantId, userId };
  const actor = { ...auth, companyId };
  await db.user.create({ data: { id: userId, tenantId, role: "MEMBER", email: userId + "@example.invalid" } });
  const controller = new AbortController();
  const read = vi.fn(async () => "heading\nsynthetic folder fact");
  const source = { signal: controller.signal, read };
  const selection = createKnowledgeSelection();
  const run = <T>(fn: () => Promise<T>) => runWithTenant(tenantId, fn);
  const select = (grant: string, company = companyId) => run(() => selection.select(auth, { companyId: company, grant }));
  const ask = (documentId: string) => run(() => selection.answer(auth, { companyId, documentId, query: "fact" }));

  // No membership: no grant.
  expect(await run(() => selection.issueGrant(actor, source))).toBeNull();
  await db.companyMember.create({ data: { ...actor, role: "MEMBER" } });

  const token = (await run(() => selection.issueGrant(actor, source)))!;
  const { documentId } = (await select(token))!;
  expect(await ask(documentId)).toEqual({ text: "synthetic folder fact", citation: { documentId, line: 2 } });
  expect(await select(token)).toBeNull();
  // A foreign tenant context neither redeems nor answers.
  const other = (await run(() => selection.issueGrant(actor, source)))!;
  expect(await runWithTenant(foreign.tenantId, () => selection.select(auth, { companyId, grant: other }))).toBeNull();
  expect(await runWithTenant(foreign.tenantId, () => selection.answer(auth, { companyId, documentId, query: "fact" }))).toBeNull();
  // ...without destroying the actor's live selection.
  expect(await run(() => selection.list(auth, companyId))).toEqual([{ documentId }]);
  expect(await ask(documentId)).not.toBeNull();

  // Role change between pick and select refuses the grant.
  const pending = (await run(() => selection.issueGrant(actor, source)))!;
  await db.companyMember.updateMany({ where: actor, data: { role: "OWNER" } });
  expect(await select(pending)).toBeNull();
  // The earlier selection was pinned to the old version and is dropped.
  read.mockClear();
  expect(await ask(documentId)).toBeNull();
  expect(read).not.toHaveBeenCalled();
  expect(await run(() => selection.list(auth, companyId))).toEqual([]);

  // Removal revokes a live selection; rejoining does not revive it.
  const again = (await run(() => selection.issueGrant(actor, source)))!;
  const live = (await select(again))!;
  expect(await ask(live.documentId)).not.toBeNull();
  await db.companyMember.deleteMany({ where: actor });
  expect(await ask(live.documentId)).toBeNull();
  await db.companyMember.create({ data: { ...actor, role: "OWNER" } });
  expect(await ask(live.documentId)).toBeNull();
  expect(await run(() => selection.list(auth, companyId))).toEqual([]);

  // Tenant demotion of the user also changes the pinned authority.
  const t2 = (await run(() => selection.issueGrant(actor, source)))!;
  const demoted = (await select(t2))!;
  await db.user.updateMany({ where: { tenantId, id: userId }, data: { role: "ADMIN" } });
  expect(await ask(demoted.documentId)).toBeNull();
});
