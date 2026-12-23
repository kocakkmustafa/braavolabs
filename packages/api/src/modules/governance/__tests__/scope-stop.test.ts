/**
 * BRA-230 / ONY-05 — global Stop and agent locks: pure ledger rules, the reach rule and the governance gate.
 * Persistence is an honest fake: activity_log.findMany applies the tenant, action and key filters of the query.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

type Row = { id: string; tenantId: string; action: string; resource: string; resourceId: string | null; actor: string; details: unknown; createdAt: Date };
const store = vi.hoisted(() => ({ log: [] as Row[], agents: [] as Array<{ id: string; name: string; role: string; companyId: string; tenantId: string }> }));
const fail = vi.hoisted(() => ({ read: false }));
const read = vi.hoisted(() => ({ orderBy: undefined as unknown }));
vi.mock("../../../lib/logger", () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock("../../../lib/db", () => ({
  tenantTx: vi.fn(),
  prisma: {
    activityLog: {
      findMany: async (args: { where: { tenantId: string; action: { in: string[] }; OR?: Array<{ resource: string; resourceId: string }> }; orderBy: unknown }) => {
        read.orderBy = args.orderBy;
        if (fail.read) throw new Error("db down");
        const w = args.where;
        return store.log.filter((r) => r.tenantId === w.tenantId && w.action.in.includes(r.action)
          && (!w.OR || w.OR.some((k) => k.resource === r.resource && k.resourceId === r.resourceId)));
      },
    },
    pipeline: {
      findFirst: async (args: { where: { id: string; company: { tenantId: string } } }) => {
        if (fail.read) throw new Error("db down");
        return args.where.id === "p1" && args.where.company.tenantId === "t1"
          ? { companyId: "c1", pipelineType: "SEQUENTIAL", managerAgentId: null, steps: [{ agentRole: "Writer" }] } : null;
      },
    },
    agent: {
      findMany: async (args: { where: { companyId: string; company: { tenantId: string } } }) =>
        store.agents.filter((a) => a.companyId === args.where.companyId && a.tenantId === args.where.company.tenantId),
    },
  },
}));

import { activeFromLedger, checkScopeLatch, checkScopeLatchForPipeline, runCanReachAgent } from "../scope-stop";

let n = 0;
const row = (over: Partial<Row>): Row => ({ id: `log-${++n}`, tenantId: "t1", action: "governance.global_stop", resource: "tenant", resourceId: "t1", actor: "u1", details: {}, createdAt: new Date(), ...over });
const run = (over: { steps?: Array<{ agentId: string | null }>; pipelineType?: string; managerAgentId?: string | null; defs?: unknown } = {}) => ({
  steps: over.steps ?? [],
  pipeline: { pipelineType: over.pipelineType ?? "SEQUENTIAL", managerAgentId: over.managerAgentId ?? null, steps: over.defs ?? [] },
});

beforeEach(() => { store.log = []; store.agents = []; fail.read = false; process.env.GOVERNANCE_SCOPE_STOP = "true"; });
afterEach(() => { delete process.env.GOVERNANCE_SCOPE_STOP; });

describe("activeFromLedger", () => {
  it("an engage row stays active until a release row of the same key names it", () => {
    const e = row({});
    expect(activeFromLedger([e]).map((l) => l.id)).toEqual([e.id]);
    expect(activeFromLedger([e, row({ action: "governance.global_resume", details: { releases: [e.id] } })])).toEqual([]);
  });
  it("a release of another key or another id releases nothing", () => {
    const e = row({});
    const otherKey = row({ action: "governance.global_resume", resource: "company", resourceId: "c1", details: { releases: [e.id] } });
    const otherId = row({ action: "governance.global_resume", details: { releases: ["nope"] } });
    expect(activeFromLedger([e, otherKey, otherId]).map((l) => l.id)).toEqual([e.id]);
  });
  it("an engage committed after a release that did not see it stays active (no ordering needed)", () => {
    const a = row({}); const rel = row({ action: "governance.global_resume", details: { releases: [a.id] } }); const b = row({});
    expect(activeFromLedger([b, rel, a]).map((l) => l.id)).toEqual([b.id]);
  });
  it("an action that does not belong to its resource is not a latch", () => {
    expect(activeFromLedger([row({ action: "governance.agent_lock", resource: "tenant" }), row({ action: "governance.global_stop", resource: "agent", resourceId: "a1" })])).toEqual([]);
  });
  it("an agent unlock does not release a global stop and the reverse", () => {
    const g = row({}); const a = row({ action: "governance.agent_lock", resource: "agent", resourceId: "a1" });
    const rows = [g, a, row({ action: "governance.agent_unlock", resource: "tenant", resourceId: "t1", details: { releases: [g.id] } })];
    expect(activeFromLedger(rows).map((l) => l.id).sort()).toEqual([g.id, a.id].sort());
  });
});

describe("runCanReachAgent (superset of the executor matcher)", () => {
  const agent = { id: "a1", name: "Writer", role: "content_creator" };
  it("exact role, exact name, case-insensitive name, loose prefix and contains all bind", () => {
    for (const want of ["content_creator", "Writer", "writer", "content", "senior writer bot"]) {
      expect(runCanReachAgent(run({ defs: [{ agentRole: want }] }), agent)).toBe(true);
    }
  });
  it("an executed step, the manager agent and any HIERARCHICAL run reach it", () => {
    expect(runCanReachAgent(run({ steps: [{ agentId: "a1" }] }), agent)).toBe(true);
    expect(runCanReachAgent(run({ managerAgentId: "a1" }), agent)).toBe(true);
    expect(runCanReachAgent(run({ pipelineType: "HIERARCHICAL" }), agent)).toBe(true);
  });
  it("an unrelated sequential run does not", () => {
    expect(runCanReachAgent(run({ steps: [{ agentId: "a2" }], defs: [{ agentRole: "sales_agent" }, { agentRole: 7 }, null] }), agent)).toBe(false);
  });
});

describe("checkScopeLatch (governance gate)", () => {
  it("flag OFF: always allowed, no read", async () => {
    delete process.env.GOVERNANCE_SCOPE_STOP;
    fail.read = true;
    store.log = [row({})];
    expect(await checkScopeLatch(run(), "t1", "c1")).toEqual({ allowed: true });
  });
  it("tenant global stop refuses every run of the tenant, never another tenant's", async () => {
    store.log = [row({})];
    expect((await checkScopeLatch(run(), "t1", "c1")).allowed).toBe(false);
    expect((await checkScopeLatch(run(), "t2", "c9")).allowed).toBe(true);
  });
  it("company global stop refuses only that company", async () => {
    store.log = [row({ resource: "company", resourceId: "c1" })];
    expect((await checkScopeLatch(run(), "t1", "c1")).allowed).toBe(false);
    expect((await checkScopeLatch(run(), "t1", "c2")).allowed).toBe(true);
  });
  it("the ledger is read oldest first, so a second Stop does not change the latch that refuses", async () => {
    const first = row({});
    store.log = [first, row({})];
    expect((await checkScopeLatch(run(), "t1", "c1")).latch?.id).toBe(first.id);
    expect(read.orderBy).toEqual([{ createdAt: "asc" }, { id: "asc" }]);
  });
  it("released global stop allows again", async () => {
    const e = row({});
    store.log = [e, row({ action: "governance.global_resume", details: { releases: [e.id] } })];
    expect((await checkScopeLatch(run(), "t1", "c1")).allowed).toBe(true);
  });
  it("agent lock refuses a run that can reach the agent and leaves other runs alone (independent of single-run stop)", async () => {
    store.agents = [{ id: "a1", name: "Writer", role: "content_creator", companyId: "c1", tenantId: "t1" }];
    store.log = [row({ action: "governance.agent_lock", resource: "agent", resourceId: "a1" })];
    const res = await checkScopeLatch(run({ defs: [{ agentRole: "content_creator" }] }), "t1", "c1");
    expect(res).toMatchObject({ allowed: false, reason: 'Agent "Writer" is locked' });
    expect((await checkScopeLatch(run({ defs: [{ agentRole: "sales_agent" }] }), "t1", "c1")).allowed).toBe(true);
  });
  it("an agent lock never reads agents of another company or tenant", async () => {
    store.agents = [{ id: "a1", name: "Writer", role: "content_creator", companyId: "c1", tenantId: "t1" }];
    store.log = [row({ action: "governance.agent_lock", resource: "agent", resourceId: "a1" })];
    expect((await checkScopeLatch(run({ pipelineType: "HIERARCHICAL" }), "t1", "c2")).allowed).toBe(true);
  });
  it("an unreadable ledger fails closed", async () => {
    fail.read = true;
    expect(await checkScopeLatch(run(), "t1", "c1")).toEqual({ allowed: false, reason: "Stop state could not be read" });
  });
});

describe("checkScopeLatchForPipeline (scheduled tick, no run yet)", () => {
  it("refuses under a company stop or a lock on an agent its steps can reach; allows otherwise", async () => {
    store.agents = [{ id: "a1", name: "Writer", role: "x", companyId: "c1", tenantId: "t1" }, { id: "a2", name: "Seller", role: "y", companyId: "c1", tenantId: "t1" }];
    expect((await checkScopeLatchForPipeline("p1", "t1")).allowed).toBe(true);
    store.log = [row({ action: "governance.agent_lock", resource: "agent", resourceId: "a2" })];
    expect((await checkScopeLatchForPipeline("p1", "t1")).allowed).toBe(true);
    store.log = [row({ action: "governance.agent_lock", resource: "agent", resourceId: "a1" })];
    expect((await checkScopeLatchForPipeline("p1", "t1")).allowed).toBe(false);
    store.log = [row({ resource: "company", resourceId: "c1" })];
    expect((await checkScopeLatchForPipeline("p1", "t1")).allowed).toBe(false);
  });
  it("fails closed on a read error or another tenant's pipeline; reads nothing while OFF", async () => {
    expect((await checkScopeLatchForPipeline("p1", "t2")).allowed).toBe(false);
    fail.read = true;
    expect((await checkScopeLatchForPipeline("p1", "t1")).allowed).toBe(false);
    delete process.env.GOVERNANCE_SCOPE_STOP;
    expect(await checkScopeLatchForPipeline("p1", "t1")).toEqual({ allowed: true });
  });
});
