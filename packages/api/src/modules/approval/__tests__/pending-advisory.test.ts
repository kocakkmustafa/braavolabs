// BRA-503 ONY-07. The #587 advisory only over a server-bound snapshot: gates
// narrow the restriction, the reviewer never sees a refused call, any change
// between reads discards the advice, and nothing returned is authority.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const verdict = vi.hoisted(() => ({ fn: vi.fn() }));
vi.mock("../ordered-verdict", () => ({ orderedVerdictIn: verdict.fn }));

import {
  pendingBindingIn,
  adviseOver, agentCondition, effectiveRestriction, readPendingAdvice, REFUSALS, withRefusals, type PendingBinding,
} from "../pending-advisory";

// One fixed expiry, so two reads of an unchanged binding are byte-identical.
const EXPIRES = Date.now() + 10 * 60_000;
const binding = (over: Partial<PendingBinding> = {}, restriction: "deny" | "require-approval" = "require-approval"): PendingBinding => ({
  snapshot: {
    tenantId: "t1", agentId: "a1", runId: "r1", approvalId: "ap1", status: "PENDING",
    nonce: "n".repeat(32), actionHash: "v1:" + "0".repeat(64), expiresAtMs: EXPIRES, policyRevision: 7,
    facts: { type: "SPEND", risk: "medium", transfer: "unknown", restriction },
  },
  companyId: "c1", runStepId: "s1", authorizationRevision: null, policy: "require-approval", agent: "limit_unset",
  budget: { state: "within", limitMicros: "5000000", remainingMicros: "4000000", estimateMicros: "1000000" },
  agentMonth: { state: "no_limit", limitMicros: null, usedMicros: "250000" }, refusedBy: [], toolName: "generate_image", paid: true,
  ...over,
});

afterEach(() => { vi.unstubAllEnvs(); });

describe("agentCondition", () => {
  it("reads the agent's stored monthly budget; 0 is paid calls off; unreadable is null", () => {
    expect(agentCondition(null)).toBe("limit_unset");
    expect(agentCondition(undefined)).toBe("limit_unset");
    expect(agentCondition("0")).toBe("paid_off");
    expect(agentCondition({ toString: () => "0.00" })).toBe("paid_off");
    expect(agentCondition("12.50")).toBe("limit_set");
    expect(agentCondition("-1")).toBeNull();
    expect(agentCondition("abc")).toBeNull();
  });
});

describe("effectiveRestriction", () => {
  it("never relaxes the policy and denies a paid call any gate would refuse", () => {
    expect(effectiveRestriction("deny", "limit_unset", "within", true)).toBe("deny");
    expect(effectiveRestriction("deny", "limit_unset", "not_paid", false)).toBe("deny");
    expect(effectiveRestriction("require-approval", "limit_unset", "within", true)).toBe("require-approval");
    expect(effectiveRestriction("require-approval", "limit_set", "within", true)).toBe("require-approval");
    expect(effectiveRestriction("require-approval", "paid_off", "within", true)).toBe("deny");
    for (const b of ["over", "call_cap", "unknown"] as const) {
      expect(effectiveRestriction("require-approval", "limit_unset", b, true)).toBe("deny");
    }
    // A non-paid card carries no budget gate.
    expect(effectiveRestriction("require-approval", "paid_off", "not_paid", false)).toBe("require-approval");
  });
});

describe("withRefusals", () => {
  it("any refusal narrows to deny, in one fixed order and once; none changes nothing", () => {
    for (const refusal of REFUSALS) {
      expect(withRefusals(binding(), [refusal])).toMatchObject({ refusedBy: [refusal], snapshot: { facts: { restriction: "deny" } } });
    }
    expect(withRefusals(binding({ refusedBy: ["task_effect"] }), ["rate_limit", "run_budget", "rate_limit"]).refusedBy)
      .toEqual(["run_budget", "task_effect", "rate_limit"]);
    expect(withRefusals(binding(), [])).toEqual(binding());
    expect(withRefusals(binding({}, "deny"), []).snapshot.facts.restriction).toBe("deny"); // never relaxes
  });
});

describe("adviseOver", () => {
  it("returns local advice with authority none and the bound gates", async () => {
    const b = binding();
    const advice = await adviseOver(async () => b);
    expect(advice).toMatchObject({
      version: "pending-advisory.v1", authority: "none", approvalId: "ap1", restriction: "require-approval",
      agent: "limit_unset", budget: b.budget,
      unchecked: ["agent_tool_list", "run_stops"], refusedBy: [], agentMonth: b.agentMonth,
      advisory: { kind: "advisory", source: "local", flags: ["SPEND", "UNKNOWN_TRANSFER", "APPROVAL_REQUIRED"] },
    });
    // No field the decide route reads, nothing that looks like a grant.
    expect(Object.keys(advice!).sort()).toEqual([
      "advisory", "agent", "agentMonth", "approvalId", "authority", "budget", "refusedBy", "restriction", "unchecked", "version",
    ]);
    const connector = await adviseOver(async () => binding({ toolName: "mcp_demo_read" }));
    expect(connector?.unchecked).toEqual(["agent_tool_list", "run_stops", "connector_limits"]);
    // Revisions are compared server-side, never returned.
    expect(JSON.stringify(advice)).not.toMatch(/policyRevision|authorizationRevision|nonce|actionHash/);
  });

  it("never consults the reviewer for a refused call and reports POLICY_DENIED", async () => {
    const reviewer = vi.fn(async () => ({ flag: "CHECK_COST" }));
    const b = binding({ budget: { state: "over", limitMicros: "1", remainingMicros: "0", estimateMicros: "5" } }, "deny");
    const advice = await adviseOver(async () => b, reviewer);
    expect(reviewer).not.toHaveBeenCalled();
    expect(advice?.advisory).toEqual({ kind: "advisory", source: "local", flags: ["SPEND", "UNKNOWN_TRANSFER", "POLICY_DENIED"] });
    expect(advice?.restriction).toBe("deny");
  });

  it("passes only the facts to the reviewer and keeps its flag when nothing moved", async () => {
    const b = binding();
    const reviewer = vi.fn(async (input: unknown) => {
      expect(input).toEqual(b.snapshot.facts);
      return { flag: "CHECK_COST" };
    });
    const advice = await adviseOver(async () => structuredClone(b), reviewer);
    expect(reviewer).toHaveBeenCalledTimes(1);
    expect(advice?.advisory).toEqual({ kind: "advisory", source: "assisted", flags: ["SPEND", "UNKNOWN_TRANSFER", "APPROVAL_REQUIRED", "CHECK_COST"] });
  });

  it("discards advice when the binding changes during the review (budget, epoch, agent, restriction)", async () => {
    const changes: Array<(b: PendingBinding) => void> = [
      b => { b.budget.remainingMicros = "1"; },
      b => { b.snapshot.policyRevision = 8; },
      b => { b.agent = "paid_off"; },
      b => { b.snapshot.facts.restriction = "deny"; },
      b => { b.authorizationRevision = "rotated"; },
      b => { b.agentMonth!.usedMicros = "250001"; },
      b => { b.refusedBy = ["rate_limit"]; },
    ];
    for (const change of changes) {
      let n = 0;
      const read = async () => { const b = binding(); if (n++ > 0) change(b); return b; };
      expect(await adviseOver(read, async () => ({ flag: "CHECK_SCOPE" }))).toBeNull();
      n = 0;
      expect(await adviseOver(read)).toBeNull();
    }
  });

  it("discards advice when a later read fails, returns nothing, or the card expired", async () => {
    let n = 0;
    expect(await adviseOver(async () => (n++ === 0 ? binding() : null))).toBeNull();
    n = 0;
    expect(await adviseOver(async () => { if (n++ > 0) throw new Error("db"); return binding(); })).toBeNull();
    expect(await adviseOver(async () => null)).toBeNull();
    const expired = binding();
    expired.snapshot.expiresAtMs = Date.now() - 1;
    expect(await adviseOver(async () => expired)).toBeNull();
  });

  it("drops a reviewer reply that is not a known finding (source unavailable, no extra flag)", async () => {
    const advice = await adviseOver(async () => binding(), async () => ({ flag: "APPROVE", grant: true }));
    expect(advice?.advisory).toEqual({ kind: "advisory", source: "unavailable", flags: ["SPEND", "UNKNOWN_TRANSFER", "APPROVAL_REQUIRED"] });
  });
});

describe("readPendingAdvice", () => {
  it("is unavailable while PENDING_ADVISORY_READ is off or the id is not a string", async () => {
    vi.stubEnv("PENDING_ADVISORY_READ", "");
    await expect(readPendingAdvice({ tenantId: "t1", userId: "u1" }, "ap1")).rejects.toMatchObject({ statusCode: 404 });
    vi.stubEnv("PENDING_ADVISORY_READ", "true");
    await expect(readPendingAdvice({ tenantId: "t1", userId: "u1" }, 42)).rejects.toMatchObject({ statusCode: 404 });
  });
});

// The MCP ask branch over a fake transaction: the agent, account and grant
// revision named by the card must all match server state, else no advice.
describe("pendingBindingIn, MCP ask card", () => {
  const scope = (o: Record<string, string> = {}) => JSON.stringify([
    "mcp-ask.v1", o.agentId ?? "a1", o.companyId ?? "c1", o.runStepId ?? "s1", "inst1", o.rev ?? "rev1", "slug", "remote",
  ]);
  const fakeTx = (o: { meta?: Record<string, unknown>; stepAgent?: string | null; actor?: { tenantId: string; userId: string } | null; owner?: string; tenant?: string; steps?: unknown; effect?: object; budgetUsd?: string; costUsd?: string; end?: { expiresAt: Date | null; openEnded: boolean } } = {}) => ({
    approval: { findFirst: vi.fn(async () => ({
      id: "ap1", type: "SPEND", amountUsd: null, nonce: "n".repeat(32), actionHash: "v1:" + "0".repeat(64),
      expiresAt: new Date(Date.now() + 60_000), openEnded: false, ...o.end,
      metadata: o.meta ?? { toolName: "mcp_slug_remote", input: { q: "one" }, riskLevel: "low", mcpAskScope: scope() },
      run: {
        id: "r1", budgetUsd: o.budgetUsd ?? null, jobBudget: null, costUsd: o.costUsd ?? null, ownerUserId: o.owner ?? "u-owner",
        mcpActor: o.actor === undefined ? { tenantId: "t1", userId: "u-owner" } : o.actor,
        pipeline: { id: "p1", companyId: "c1", steps: "steps" in o ? o.steps : [{ name: "one" }] },
      },
    })) },
    runStep: {
      findFirst: vi.fn(async () => (o.stepAgent === null ? null : { id: "s1", agentId: o.stepAgent ?? "a1", stepIndex: 0, costUsd: null })),
      findMany: vi.fn(async () => []), aggregate: vi.fn(async () => ({ _sum: { costUsd: null } })),
    },
    taskEffect: { findFirst: vi.fn(async (_q: { where: { effectKey: string } }) => o.effect ?? null) },
    agent: { findFirst: vi.fn(async () => ({ id: "a1", monthlyBudgetUsd: null })) },
    activityLog: { findMany: vi.fn(async () => []) },
    $queryRaw: vi.fn(async () => [{ epoch: "12", tenant: o.tenant ?? "t1" }]),
  });
  const actor = { tenantId: "t1", userId: "u-viewer" };
  const call = (tx: ReturnType<typeof fakeTx>) => pendingBindingIn(tx as never, actor, "ap1");

  // Such a card only exists with exact approval on (tool-executor.ts, cannotAsk).
  beforeEach(() => { vi.stubEnv("EXACT_ACTION_APPROVAL", "true"); });
  afterEach(() => { vi.unstubAllEnvs(); });

  it("reads a card that waits for a person: no end, the same binding every time; without the mark a card needs its date", async () => {
    verdict.fn.mockResolvedValue({ authorizationRevision: "rev1", effect: "require-approval" });
    const waits = fakeTx({ end: { expiresAt: null, openEnded: true } });
    const first = await call(waits);
    expect(first!.snapshot.expiresAtMs).toBeGreaterThan(Date.now());
    expect(await call(waits)).toEqual(first);
    expect(await call(fakeTx({ end: { expiresAt: null, openEnded: false } }))).toBeNull();
  });

  it("says that the call is refused once exact approval is off", async () => {
    verdict.fn.mockResolvedValue({ authorizationRevision: "rev1", effect: "require-approval" });
    expect((await call(fakeTx()))?.refusedBy).toEqual([]);
    vi.stubEnv("EXACT_ACTION_APPROVAL", "false");
    expect(await call(fakeTx())).toMatchObject({ refusedBy: ["policy"], snapshot: { facts: { restriction: "deny" } } });
  });

  it("binds the ordered verdict for the pinned account, agent and installation", async () => {
    verdict.fn.mockResolvedValue({ authorizationRevision: "rev1", effect: "require-approval" });
    const b = await call(fakeTx());
    expect(verdict.fn).toHaveBeenLastCalledWith(expect.anything(), {
      tenantId: "t1", accountId: "u-owner", companyId: "c1", agentId: "a1", installationId: "inst1", toolName: "mcp_slug_remote",
    });
    expect(b).toMatchObject({
      policy: "require-approval", authorizationRevision: "rev1", budget: { state: "not_paid" },
      snapshot: { policyRevision: 12, agentId: "a1", facts: { restriction: "require-approval", transfer: "external", risk: "low" } },
    });
    verdict.fn.mockResolvedValue({ authorizationRevision: "rev1", effect: "deny" });
    expect((await call(fakeTx()))?.snapshot.facts.restriction).toBe("deny");
  });

  it("binds the step's share of the run's allowance and the task effect for a card that costs nothing", async () => {
    verdict.fn.mockResolvedValue({ authorizationRevision: "rev1", effect: "require-approval" });
    const refused = async (o: Parameters<typeof fakeTx>[0]) => (await call(fakeTx(o)))?.refusedBy;
    expect(await refused({})).toEqual([]);
    expect(await refused({ budgetUsd: "1.00", costUsd: "0.50" })).toEqual([]);
    expect(await refused({ budgetUsd: "1.00", costUsd: "1.00" })).toEqual(["step_allowance"]);
    for (const steps of [null, [], "x", [{ order: "a" }], [null]]) expect(await refused({ steps }), JSON.stringify(steps)).toEqual(["step_allowance"]);

    const taken = fakeTx({ effect: { runId: "r1" } });
    vi.stubEnv("RUN_TASK_EFFECTS", "");
    expect((await call(taken))?.refusedBy).toEqual([]);
    expect(taken.taskEffect.findFirst).not.toHaveBeenCalled();
    vi.stubEnv("RUN_TASK_EFFECTS", "true");
    expect((await call(taken))?.refusedBy).toEqual(["task_effect"]);
    expect(taken.taskEffect.findFirst.mock.calls[0][0].where).toMatchObject({ tenantId: "t1", runId: "r1", effectKey: expect.stringMatching(/^[0-9a-f]{64}$/) });
    expect(await refused({})).toEqual([]);
    // An input that cannot be bound never runs.
    expect(await refused({ meta: { toolName: "mcp_slug_remote", mcpAskScope: scope() } })).toEqual(["task_effect"]);
  });

  it("gives no binding when anything named by the card does not match", async () => {
    verdict.fn.mockResolvedValue({ authorizationRevision: "rev1", effect: "require-approval" });
    const bad = [
      fakeTx({ meta: { toolName: "mcp_slug_remote", mcpAskScope: scope({ companyId: "c2" }) } }),
      fakeTx({ stepAgent: "a2" }),
      fakeTx({ stepAgent: null }),
      fakeTx({ actor: null }),
      fakeTx({ actor: { tenantId: "t2", userId: "u-owner" } }),
      fakeTx({ owner: "someone-else" }),
      fakeTx({ meta: { toolName: "mcp_slug_remote", mcpAskScope: scope(), paidAgentStep: "s2" } }),
      fakeTx({ meta: { toolName: "mcp_slug_remote", mcpAskScope: scope(), paidAgentStep: 7 } }),
      fakeTx({ meta: { toolName: "mcp_slug_remote", mcpAskScope: "{not json", paidAgentStep: "s1" } }),
      fakeTx({ meta: { toolName: "mcp_slug_remote", mcpAskScope: "[\"mcp-ask.v0\"]" } }),
      fakeTx({ meta: { toolName: "mcp_slug_remote", mcpAskScope: "{not json" } }),
      fakeTx({ meta: { mcpAskScope: scope() } }),
      fakeTx({ tenant: "t2" }),
    ];
    for (const tx of bad) expect(await call(tx)).toBeNull();
    // A rotated grant revision: the card was asked under another authority.
    verdict.fn.mockResolvedValue({ authorizationRevision: "rev2", effect: "require-approval" });
    expect(await call(fakeTx())).toBeNull();
    verdict.fn.mockRejectedValue(new Error("unavailable"));
    expect(await call(fakeTx())).toBeNull();
  });
});
