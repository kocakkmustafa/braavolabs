import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runWithTenant } from "../../lib/tenant-context";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

describe.skipIf(!hasTestDb)("member provider credentials (synthetic only)", () => {
  let db: ReturnType<typeof makeClient>;
  let service: typeof import("../../services/member-provider-key");
  const tenants: string[] = [];

  beforeAll(async () => {
    bindEnvToTestDb();
    db = makeClient();
    service = await import("../../services/member-provider-key");
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function fixture() {
    const seed = await seedTenant(db, "memberkey");
    const { tenantId, companyId } = seed;
    tenants.push(tenantId);
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    async function member() {
      const userId = randomUUID();
      await db.user.create({ data: { tenantId, id: userId, email: userId + "@example.invalid", aiConsentAt: new Date() } });
      const { id } = await db.companyMember.create({ data: { tenantId, userId, companyId } });
      return { tenantId, userId, companyId, membershipId: id, provider: "OPENAI" as const };
    }
    const a = await member();
    const b = await member();
    const assign = (ownerUserId: string | null) => db.run.update({ where: { tenantId, id: runId }, data: { ownerUserId } });
    await assign(a.userId);
    const calls: string[] = [];
    const use = (actor: Parameters<typeof service.setMemberProviderKey>[1]) =>
      runWithTenant(tenantId, () => service.useMemberProviderKey(actor, { ...actor, runId }, (provider, key) => {
        calls.push(provider + ":" + key);
      }));
    const set = (actor: Parameters<typeof service.setMemberProviderKey>[1], key: string | null) =>
      runWithTenant(tenantId, () => service.setMemberProviderKey(actor, actor, key));
    return { a, b, set, use, assign, calls, runId, tenantId };
  }
  const denied = (p: Promise<void>) => expect(p).rejects.toThrow(/^Member credential unavailable$/);

  it("requires the current owner and their exact provider, including after reassignment", async () => {
    const { a, b, set, use, assign, calls } = await fixture();
    await set(a, "first");
    await denied(use(b));
    await denied(use({ ...a, provider: "GOOGLE" }));
    await expect(use(a)).resolves.toBeUndefined();
    await assign(b.userId);
    await denied(use(a));
    await denied(use(b));
    await set(b, "second");
    await use(b);
    await set(b, "rotated");
    await use(b);
    await set(b, null);
    await denied(use(b));
    await assign(null);
    await denied(use(a));
    expect(calls).toEqual(["OPENAI:first", "OPENAI:second", "OPENAI:rotated"]);
  });

  it("never revives a removed membership or accepts a foreign write", async () => {
    const { a, b, set, use, calls, tenantId } = await fixture();
    await set(a, "original");
    await denied(set({ ...a, userId: b.userId }, "overwrite"));
    await db.companyMember.delete({ where: { tenantId, id: a.membershipId } });
    const { id } = await db.companyMember.create({ data: { tenantId, companyId: a.companyId, userId: a.userId } });
    expect(await db.memberProviderKey.count({ where: { tenantId } })).toBe(0);
    await denied(use(a));
    await denied(use({ ...a, membershipId: id }));
    expect(calls).toEqual([]);
  });

  it("denies a session presenting another member’s otherwise valid binding", async () => {
    const { a, b, set, tenantId, runId } = await fixture();
    await set(a, "personal");
    await runWithTenant(tenantId, async () => {
      await denied(service.setMemberProviderKey(b, a, "replacement"));
      await denied(service.useMemberProviderKey(b, { ...a, runId }, () => undefined));
    });
  });

  it("isolates teams for the same user, tenants and swapped ciphertext", async () => {
    const { a, b, set, use, calls, tenantId } = await fixture();
    const { id: companyId } = await db.company.create({ data: { tenantId, slug: randomUUID(), name: "other", status: "ACTIVE" } });
    const { id: membershipId } = await db.companyMember.create({ data: { tenantId, companyId, userId: a.userId } });
    const other = { ...a, companyId, membershipId };
    await set(other, "other");
    await denied(use(other));
    await denied(use(a));
    await denied(set((await fixture()).a, "foreign"));
    await set(a, "original");
    await set(b, "different");
    const copy = await db.memberProviderKey.findFirstOrThrow({ where: { tenantId, membershipId: b.membershipId } });
    await db.memberProviderKey.updateMany({ where: { tenantId, membershipId: a.membershipId }, data: { ciphertext: copy.ciphertext } });
    await denied(use(a));
    expect(calls).toEqual([]);
  });

  it("denies ambiguous IDs, unbound callers and non-running job state", async () => {
    const { a, set, use, calls, tenantId, runId } = await fixture();
    await set(a, "local");
    await denied(use({ ...a, userId: " " + a.userId }));
    await denied(service.setMemberProviderKey(a, a, "unbound"));
    await db.run.update({ where: { tenantId, id: runId }, data: { state: "RESUMING" } });
    await denied(use(a));
    expect(calls).toEqual([]);
  });

  it("suppresses transport errors and rechecks consent", async () => {
    const { a, set, use, calls, tenantId, runId } = await fixture();
    await set(a, "synthetic");
    let reached = false;
    await denied(runWithTenant(tenantId, () => service.useMemberProviderKey(a, { ...a, runId }, (_, key) => {
      reached = true;
      throw new Error(key);
    })));
    expect(reached).toBe(true);
    await db.user.update({ where: { tenantId, id: a.userId }, data: { aiConsentAt: null } });
    await denied(use(a));
    expect(calls).toEqual([]);
  });
});
