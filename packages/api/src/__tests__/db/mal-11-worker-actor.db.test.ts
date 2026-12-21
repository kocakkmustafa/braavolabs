// MAL-11: worker identity for team model and effort limits on a real
// PostgreSQL (owner and the restricted aicos_app role in CI). The queued run's
// server-written owner is the only actor; membership and role are re-read per
// attempt. Synthetic policy and model only: no provider call, no key.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();
process.env.RLS_BIND_SYSTEM_SCOPE = "true";

describe.skipIf(!hasTestDb)("MAL-11 run owner as the team dispatch actor", () => {
  let db: ReturnType<typeof makeClient>;
  let policy: typeof import("../../services/team-model-policy");
  let ctx: typeof import("../../lib/tenant-context");
  const tenants: string[] = [];
  const model = { provider: "CEREBRAS" as const, model: "gpt-oss-120b", apiKey: "" };

  beforeAll(async () => {
    db = makeClient();
    policy = await import("../../services/team-model-policy");
    ctx = await import("../../lib/tenant-context");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function fixture(label: string) {
    const seed = await seedTenant(db, label);
    tenants.push(seed.tenantId);
    const userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: userId + "@example.invalid", role: "ADMIN" } });
    const member = await db.companyMember.create({ data: { tenantId: seed.tenantId, userId, companyId: seed.companyId } });
    const runId = await seedRun(db, seed, "RUNNING", "RUNNING");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: userId } });
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: seed.tenantId, companyId: seed.companyId,
      allowed: [{ provider: model.provider, model: model.model }], maxEffort: "medium" }]));
    const team = { tenantId: seed.tenantId, companyId: seed.companyId };
    // As the pipeline-runs worker: system scope, no request, only the queued run id and tenant.
    const asWorker = <T>(fn: () => Promise<T>, queuedTenant: string | null = seed.tenantId, id = runId) =>
      ctx.runWithoutTenant("worker:pipeline-runs", () => policy.withRunOwnerActor(id, queuedTenant ?? undefined, fn));
    const attempt = () => policy.teamDispatch(seed.tenantId, team)!(model, "high");
    return { ...seed, userId, membershipId: member.id, runId, team, asWorker, attempt };
  }

  it("authorizes the current owner with the capped effort and rechecks membership, role and ownership per attempt", async () => {
    const f = await fixture("mal11a");
    await f.asWorker(async () => {
      expect(await f.attempt()).toBe("medium");
      await db.user.update({ where: { id: f.userId }, data: { role: "MEMBER" } });
      await expect(f.attempt()).rejects.toThrow("Team model");
      await db.user.update({ where: { id: f.userId }, data: { role: "ADMIN" } });
      expect(await f.attempt()).toBe("medium");
      const second = randomUUID();
      await db.user.create({ data: { id: second, tenantId: f.tenantId, email: second + "@example.invalid", role: "ADMIN" } });
      await db.run.update({ where: { id: f.runId }, data: { ownerUserId: second } });
      await expect(f.attempt()).rejects.toThrow("Team model");
      await db.run.update({ where: { id: f.runId }, data: { ownerUserId: f.userId } });
      expect(await f.attempt()).toBe("medium");
      await db.companyMember.delete({ where: { id: f.membershipId } });
      await expect(f.attempt()).rejects.toThrow("Team model");
    });
  });

  it("refuses an ownerless run, a job without tenant and a job queued under another tenant", async () => {
    const f = await fixture("mal11b");
    const other = await fixture("mal11c");
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([f, other].map(x => ({ tenantId: x.tenantId, companyId: x.companyId,
      allowed: [{ provider: model.provider, model: model.model }] }))));
    let refused = 0;
    const denied = async () => { expect(() => policy.teamDispatch(f.tenantId, f.team)).toThrow("Team model"); refused++; };
    await f.asWorker(denied, null);
    await f.asWorker(denied, other.tenantId);
    await db.run.update({ where: { id: f.runId }, data: { ownerUserId: other.userId } });
    await f.asWorker(denied);
    await db.run.update({ where: { id: f.runId }, data: { ownerUserId: null } });
    await f.asWorker(denied);
    expect(refused).toBe(4);
  });

  it("changes nothing when no policy is configured", async () => {
    const f = await fixture("mal11d");
    vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
    expect(await f.asWorker(async () => policy.teamDispatch(f.tenantId, f.team))).toBeUndefined();
  });
});
