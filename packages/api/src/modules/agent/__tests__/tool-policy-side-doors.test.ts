/**
 * BRA-217 side doors: the paths that write an agent's tools WITHOUT a client typing them (rollback restores old
 * state, template install / publish copy foreign state) plus the delta rule on a normal update. A refusal must
 * leave no trace: no agent write, no version row, no audit row, no company.
 *
 * Mutation notes (run by hand before review, see PR body): passing the agent's current tools as `previous` in
 * rollbackToVersion, or in the template install guard, makes the "side door" tests below go red.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  tenantTx: vi.fn(),
  tenantFind: vi.fn(),
  plan: vi.fn(),
  rec: { calls: [] as string[] },
}));
vi.mock("../../../lib/db", () => ({
  prisma: { tenant: { findUnique: h.tenantFind }, companyTemplate: { findUnique: vi.fn() } },
  tenantTx: h.tenantTx,
}));
vi.mock("../../../lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("../../billing/entitlement-ledger.service", () => ({ getEffectivePlan: h.plan }));

import { classifyTool } from "../tool-policy";
import { getToolNames } from "../registry";
import { rollbackToVersion } from "../version-control";
import { materialiseTemplate } from "../../templates/templates.service";
import { updateAgentWithHistory } from "../../company/agent-update";

const ELEVATED = getToolNames().find((n) => classifyTool(n) === "elevated")!;
const PAID = getToolNames().find((n) => classifyTool(n) === "paid")!;
const MEMBER = { role: "MEMBER" };

beforeEach(() => {
  vi.clearAllMocks();
  h.rec.calls = [];
  h.tenantFind.mockResolvedValue({ plan: "TEAM" });
  h.plan.mockResolvedValue("TEAM");
});

function rec(name: string) {
  return vi.fn(async (..._a: unknown[]) => { h.rec.calls.push(name); return {}; });
}

describe("rollback is a side door", () => {
  function fakeTx(snapshotTools: unknown, current: unknown) {
    const agentUpdate = rec("agent.update");
    return {
      agentUpdate,
      tx: {
        agentVersion: {
          findUnique: vi.fn(async () => ({ snapshot: { name: "a", role: "r", systemPrompt: "p", tools: snapshotTools, model: "m", maxTokens: 1, autonomy: "x" } })),
          findFirst: vi.fn(async () => null),
          create: rec("agentVersion.create"),
        },
        agent: { findUnique: vi.fn(async () => ({ tools: current })), update: agentUpdate },
      } as any,
    };
  }

  it("a MEMBER cannot roll back to a snapshot with an elevated tool, even if the agent carries it today; nothing is written", async () => {
    const { tx } = fakeTx([ELEVATED], [ELEVATED]);
    await expect(rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "MEMBER" }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(h.rec.calls).toEqual([]);
  });

  it("a paid tool in the snapshot is refused for every role while paid is off", async () => {
    const { tx } = fakeTx([PAID], []);
    await expect(rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "OWNER" }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(h.rec.calls).toEqual([]);
  });

  // BRA-271: a tool that was valid when the version was saved can be unregistered later (renamed / retired). The user did
  // not type the name, so the rollback restores everything else and REPORTS the name (the NL-edit way) instead of a 400.
  it("BRA-271: an unregistered name in a stored snapshot is dropped and reported; the rest of the rollback is applied", async () => {
    const { tx, agentUpdate } = fakeTx(["ghost_tool"], []);
    const res = await rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "OWNER" });
    expect(res.droppedTools).toEqual(["ghost_tool"]);
    expect((agentUpdate.mock.calls[0][0] as any).data.tools).toEqual([]);
    expect(h.rec.calls).toContain("agent.update");
    expect(h.rec.calls).toContain("agentVersion.create");
  });

  it("BRA-271: valid names are kept next to the dropped one, and the dropped list is distinct and ordered", async () => {
    const OPEN = getToolNames().find((n) => classifyTool(n) === "open")!;
    const { tx, agentUpdate } = fakeTx([OPEN, "ghost_a", "ghost_a", "ghost_b"], []);
    const res = await rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "MEMBER" });
    expect((agentUpdate.mock.calls[0][0] as any).data.tools).toEqual([OPEN]);
    expect(res.droppedTools).toEqual(["ghost_a", "ghost_b"]);
  });

  it("BRA-271: a rollback with nothing to drop reports an empty list (unchanged result otherwise)", async () => {
    const { tx } = fakeTx([ELEVATED], []);
    const res = await rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "OWNER" });
    expect(res.droppedTools).toEqual([]);
  });

  it("BRA-271 boundary: an unregistered name does NOT hide a role refusal — an elevated tool for a MEMBER still gives 403 and writes nothing", async () => {
    const { tx } = fakeTx(["ghost_tool", ELEVATED], []);
    await expect(rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "MEMBER" }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(h.rec.calls).toEqual([]);
  });

  it("BRA-271 boundary: a snapshot whose tools field is not a list (corrupt) is still a 400, not an empty restore; nothing written", async () => {
    const { tx } = fakeTx("not-a-list", []);
    await expect(rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "OWNER" }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(h.rec.calls).toEqual([]);
  });

  it("BRA-271 boundary: a paid tool next to an unregistered one is still refused (403), nothing written", async () => {
    const { tx } = fakeTx(["ghost_tool", PAID], []);
    await expect(rollbackToVersion("a1", 1, "u1", tx, { tenantId: "t", role: "OWNER" }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(h.rec.calls).toEqual([]);
  });

  it("an OWNER on a TEAM plan may restore an elevated tool; an old snapshot without `tools` leaves tools untouched", async () => {
    const a = fakeTx([ELEVATED], []);
    await rollbackToVersion("a1", 1, "u1", a.tx, { tenantId: "t", role: "OWNER" });
    expect((a.agentUpdate.mock.calls[0][0] as any).data.tools).toEqual([ELEVATED]);
    const b = fakeTx(undefined, [ELEVATED]);
    await rollbackToVersion("a1", 1, "u1", b.tx, { tenantId: "t", role: "MEMBER" });
    expect((b.agentUpdate.mock.calls[0][0] as any).data.tools).toBeUndefined();
  });
});

describe("template install is a side door", () => {
  const snap = (tools: unknown[]) => ({
    name: "T", description: null, primitives: ["CONTENT"], pipelines: [], memorySeeds: [],
    agents: [{ handle: "h", name: "A", role: "r", systemPrompt: "p", model: "m", maxTokens: 1, tools }],
  }) as any;

  it("a MEMBER installing a template whose agent carries an elevated tool is refused before any transaction", async () => {
    await expect(materialiseTemplate("tpl", "t", snap([ELEVATED]), {}, "u1", MEMBER)).rejects.toMatchObject({ statusCode: 403 });
    expect(h.tenantTx).not.toHaveBeenCalled();
  });

  it("an unregistered / malformed template tool is a 400 before any transaction, for every role", async () => {
    for (const role of ["MEMBER", "ADMIN", "OWNER"]) {
      await expect(materialiseTemplate("tpl", "t", snap(["ghost_tool"]), {}, "u1", { role })).rejects.toMatchObject({ statusCode: 400 });
      await expect(materialiseTemplate("tpl", "t", snap([{ name: "x" }]), {}, "u1", { role })).rejects.toMatchObject({ statusCode: 400 });
    }
    expect(h.tenantTx).not.toHaveBeenCalled();
  });

  it("the second agent's elevated tool refuses the whole install (no partial company)", async () => {
    const s = snap(["delegate"]);
    s.agents.push({ ...s.agents[0], handle: "h2", tools: [ELEVATED] });
    await expect(materialiseTemplate("tpl", "t", s, {}, "u1", MEMBER)).rejects.toMatchObject({ statusCode: 403 });
    expect(h.tenantTx).not.toHaveBeenCalled();
  });
});

describe("updateAgentWithHistory: delta rule and no trace on refusal", () => {
  function setup(current: unknown) {
    const writes: string[] = [];
    const w = (n: string) => vi.fn(async (a: any) => { writes.push(n); return { id: "a1", ...(a?.data ?? {}) }; });
    const tx: any = {
      company: { findFirst: vi.fn(async () => ({ id: "c1" })) },
      $queryRaw: vi.fn(async () => [{ id: "a1" }]),
      agent: { findFirst: vi.fn(async () => ({ id: "a1", name: "n", tools: current })), update: w("agent.update") },
      agentVersion: { findFirst: vi.fn(async () => null), create: w("agentVersion.create") },
      activityLog: { create: w("activityLog.create") },
    };
    h.tenantTx.mockImplementation(async (fn: any) => fn(tx));
    return { tx, writes };
  }
  const base = { tenantId: "t", companyId: "c1", agentId: "a1", actor: "u1", kind: "update" as const };

  it("a MEMBER adding an elevated tool is refused and nothing is written", async () => {
    const { writes } = setup(["delegate"]);
    await expect(updateAgentWithHistory({ ...base, data: { tools: ["delegate", ELEVATED] }, toolActor: MEMBER }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(writes).toEqual([]);
  });

  it("a MEMBER editing an agent that already carries the elevated tool keeps it (delta only)", async () => {
    const { tx, writes } = setup([ELEVATED]);
    await updateAgentWithHistory({ ...base, data: { name: "renamed", tools: [ELEVATED] }, toolActor: MEMBER });
    expect(writes).toEqual(["agentVersion.create", "agent.update", "activityLog.create"]);
    expect(tx.agent.update.mock.calls[0][0].data.tools).toEqual([ELEVATED]);
  });

  it("a MEMBER may remove an elevated tool; a name-only update does not consult the policy", async () => {
    const { tx } = setup([ELEVATED]);
    await updateAgentWithHistory({ ...base, data: { tools: [] }, toolActor: MEMBER });
    expect(tx.agent.update.mock.calls[0][0].data.tools).toEqual([]);
    await updateAgentWithHistory({ ...base, data: { name: "x" }, toolActor: MEMBER });
    expect(h.plan).not.toHaveBeenCalled();
  });

  it("an unknown tool name is a 400 for an OWNER too", async () => {
    const { writes } = setup([]);
    await expect(updateAgentWithHistory({ ...base, data: { tools: ["ghost_tool"] }, toolActor: { role: "OWNER" } }))
      .rejects.toMatchObject({ statusCode: 400 });
    expect(writes).toEqual([]);
  });
});
