import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "../../../__tests__/db/db-harness";
import { runWithTenant } from "../../../lib/tenant-context";

bindEnvToTestDb();

it.skipIf(!hasTestDb)("revalidates a private synthetic document across revocation and stale authority", async t => {
  const { bindKnowledgeDocument } = await import("../knowledge-source");
  const { prisma } = await import("../../../lib/db");
  const db = makeClient();
  const tenants: string[] = [];
  t.onTestFinished(async () => {
    await dropTenants(db, tenants);
    await Promise.all([db.$disconnect(), prisma.$disconnect()]);
  });
  const { tenantId, companyId } = await seedTenant(db, "source");
  tenants.push(tenantId);
  const foreign = await seedTenant(db, "foreign");
  tenants.push(foreign.tenantId);
  const userId = randomUUID();
  const actor = { tenantId, companyId, userId };
  const controller = new AbortController();
  const read = vi.fn(async () => "one\nsynthetic data");
  const bind = () => bindKnowledgeDocument(actor, { signal: controller.signal, read });
  await db.user.create({ data: { id: userId, tenantId, role: "ADMIN", email: userId + "@example.invalid" } });
  await runWithTenant(tenantId, async () => {
    expect(await bind()).toBeNull();
    expect(read).not.toHaveBeenCalled();
    const join = () => db.companyMember.create({ data: { ...actor, role: "OWNER" } });
    await join();
    const source = (await bind())!;
    expect(await source.answer(actor, "absent")).toBeNull();
    // No uncited path: the binding exposes a cited answer and revoke only.
    expect(Object.keys(source).sort()).toEqual(["answer", "documentId", "revoke"]);
    expect(await source.answer(actor, "data")).toEqual({
      text: "synthetic data", citation: { documentId: source.documentId, line: 2 },
    });
    const alternate = (await bindKnowledgeDocument(actor, {
      signal: controller.signal, read: async () => "alternate data",
    }))!;
    expect(alternate.documentId).not.toBe(source.documentId);
    expect(await alternate.answer(actor, "data")).toEqual({
      text: "alternate data", citation: { documentId: alternate.documentId, line: 1 },
    });
    expect(await source.answer(actor, "alternate")).toBeNull();
    alternate.revoke();
    expect(await alternate.answer(actor, "data")).toBeNull();
    read.mockClear();
    for (const other of [{ userId: randomUUID() }, { tenantId: foreign.tenantId }, { companyId: foreign.companyId }]) {
      expect(await source.answer({ ...actor, ...other }, "data")).toBeNull();
    }
    expect(await runWithTenant(foreign.tenantId, () => source.answer(actor, "data"))).toBeNull();
    expect(read).not.toHaveBeenCalled();
    await db.user.updateMany({ where: { tenantId, id: userId }, data: { role: "MEMBER" } });
    await db.user.updateMany({ where: { tenantId, id: userId }, data: { role: "ADMIN" } });
    expect(await source.answer(actor, "data")).toBeNull();
    expect(read).not.toHaveBeenCalled();

    const changed = (await bind())!;
    read.mockImplementationOnce(async () => {
      await db.companyMember.updateMany({ where: actor, data: { role: "MEMBER" } });
      return "one\nsynthetic data";
    });
    expect(await changed.answer(actor, "data")).toBeNull();
    const removed = (await bind())!;
    await db.companyMember.deleteMany({ where: actor });
    expect(await bind()).toBeNull();
    await join();
    expect(await removed.answer(actor, "data")).toBeNull();

    const stale = (await bind())!;
    read.mockResolvedValueOnce("changed data");
    expect(await stale.answer(actor, "data")).toBeNull();
    expect(await stale.answer(actor, "data")).toBeNull();
    const cancelled = (await bind())!;
    read.mockImplementationOnce(async () => {
      cancelled.revoke();
      return "one\nsynthetic data";
    });
    expect(await cancelled.answer(actor, "data")).toBeNull();
    const lost = (await bind())!;
    controller.abort();
    expect(await lost.answer(actor, "data")).toBeNull();
  });
});
