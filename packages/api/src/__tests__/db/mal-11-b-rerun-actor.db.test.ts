// MAL-11 b: POST /runs/steps/:id/rerun under a team model policy on a real
// PostgreSQL (schema owner, and the restricted aicos_app role in CI). The real
// handler binds the run's server-recorded owner, never the requester; each
// model call rechecks membership, role and ownership. Ownerless runs stay
// refused; an unset policy binds nothing. The step's model calls are stood in
// by the dispatch decision itself: no provider call, no key, no spend.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant } from "./db-harness";

bindEnvToTestDb();

const m = vi.hoisted(() => ({ calls: [] as Array<() => Promise<void>>, outcomes: [] as unknown[] }));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn() }));
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/pipeline/executor", () => ({
  executeStep: async () => {
    for (const call of m.calls) await call();
    return { stepId: "", status: "COMPLETED" };
  },
}));

type Handler = (req: unknown, res: unknown, next: (e?: unknown) => void) => Promise<void> | void;

describe.skipIf(!hasTestDb)("MAL-11 b rerun dispatches as the run owner", () => {
  let db: ReturnType<typeof makeClient>;
  let policy: typeof import("../../services/team-model-policy");
  let ctx: typeof import("../../lib/tenant-context");
  let rerun: Handler;
  const tenants: string[] = [];
  const model = { provider: "CEREBRAS" as const, model: "gpt-oss-120b", apiKey: "" };

  beforeAll(async () => {
    db = makeClient();
    policy = await import("../../services/team-model-policy");
    ctx = await import("../../lib/tenant-context");
    const { runRouter } = await import("../../modules/run/router");
    const route = (runRouter as unknown as { stack: Array<{ route?: { path: string; methods: Record<string, boolean>; stack: Array<{ handle: Handler }> } }> })
      .stack.find(l => l.route?.path === "/steps/:id/rerun" && l.route.methods.post)?.route;
    if (!route) throw new Error("rerun route not mounted");
    rerun = route.stack[route.stack.length - 1].handle;
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, tenants);
    await db.$disconnect();
  });
  beforeEach(() => { m.calls.length = 0; m.outcomes.length = 0; });

  async function fixture(label: string) {
    const seed = await seedTenant(db, label);
    tenants.push(seed.tenantId);
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "s", agentRole: "operator", order: 0 }] as never } });
    const user = async (role: string) => {
      const id = randomUUID();
      await db.user.create({ data: { id, tenantId: seed.tenantId, email: `${id}@example.invalid`, role: role as never } });
      const member = await db.companyMember.create({ data: { tenantId: seed.tenantId, userId: id, companyId: seed.companyId } });
      return { id, membershipId: member.id };
    };
    const owner = await user("ADMIN");
    // Another admin of the same company: a rerun they request must not dispatch as the owner.
    const requester = await user("ADMIN");
    const runId = await seedRun(db, seed, "FAILED", "FAILED");
    await db.run.update({ where: { id: runId }, data: { ownerUserId: owner.id } });
    const step = await db.runStep.create({ data: { runId, stepIndex: 0, name: "s", status: "FAILED", reasoning: "seed" } });
    vi.stubEnv("TEAM_MODEL_POLICIES", JSON.stringify([{ tenantId: seed.tenantId, companyId: seed.companyId,
      allowed: [{ provider: model.provider, model: model.model }], maxEffort: "medium" }]));
    const team = { tenantId: seed.tenantId, companyId: seed.companyId };
    const attempt = () => async () => {
      try {
        const authorize = policy.teamDispatch(seed.tenantId, team);
        m.outcomes.push(authorize ? await authorize(model, "high") : "unchanged");
      } catch (e) { m.outcomes.push((e as Error).message); }
    };
    // As the real auth middleware does: the request runs bound to the requester's tenant.
    const invoke = async (body: unknown = {}, as = owner.id) => {
      let err: unknown;
      await db.runStep.update({ where: { id: step.id }, data: { status: "FAILED" } });
      await ctx.runWithTenant(seed.tenantId, async () => {
        await rerun({ params: { id: step.id }, body, query: {}, auth: { tenantId: seed.tenantId, userId: as, role: "ADMIN" } },
          { json: () => undefined, status() { return this; } }, (e?: unknown) => { err = e; });
      });
      if (err) throw err;
    };
    return { ...seed, owner, requester, runId, attempt, invoke };
  }

  it("binds the owner, caps effort and rechecks role, ownership and membership per call", async () => {
    const f = await fixture("mal11ba");
    m.calls.push(f.attempt(),
      async () => { await db.user.update({ where: { id: f.owner.id }, data: { role: "MEMBER" } }); }, f.attempt(),
      async () => { await db.user.update({ where: { id: f.owner.id }, data: { role: "ADMIN" } }); }, f.attempt(),
      async () => { await db.run.update({ where: { id: f.runId }, data: { ownerUserId: f.requester.id } }); }, f.attempt(),
      async () => { await db.run.update({ where: { id: f.runId }, data: { ownerUserId: f.owner.id } }); }, f.attempt(),
      async () => { await db.companyMember.delete({ where: { id: f.owner.membershipId } }); }, f.attempt());
    await f.invoke({ ownerUserId: f.requester.id, userId: f.requester.id });
    const denied = "Team model policy denied dispatch";
    expect(m.outcomes).toEqual(["medium", denied, "medium", denied, "medium", denied]);
  });

  it("refuses a rerun by another admin of the company and an ownerless run", async () => {
    const f = await fixture("mal11bb");
    m.calls.push(f.attempt());
    await f.invoke({}, f.requester.id);
    await db.run.update({ where: { id: f.runId }, data: { ownerUserId: null } });
    await f.invoke();
    expect(m.outcomes).toEqual(["Team model policy denied dispatch", "Team model policy denied dispatch"]);
  });

  it("changes nothing when no policy is configured", async () => {
    const f = await fixture("mal11bc");
    vi.stubEnv("TEAM_MODEL_POLICIES", undefined);
    m.calls.push(f.attempt());
    await f.invoke();
    expect(m.outcomes).toEqual(["unchanged"]);
  });
});
