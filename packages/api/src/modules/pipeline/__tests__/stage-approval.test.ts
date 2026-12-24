/** AJS-09: which steps wait for a person, what the approval is bound to and what may be saved. The database path is in stage-approval.db.test.ts. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/db", () => ({ prisma: {}, tenantTx: vi.fn() }));
vi.mock("../../../services/push", () => ({ notifyTenantUsers: vi.fn() }));
vi.mock("../../../lib/logger", () => ({ logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
import { computeActionHash } from "../../approval/exact-action";
import { inRunnerOrder } from "../milestone-evidence";
import { assertGatesCanBeKept, buildStageAction, stageNeedsApproval } from "../stage-approval";

const step = (name: string, order: number, config?: unknown) => ({ name, order, agentRole: "dev", ...(config === undefined ? {} : { config }) });
const plan = [step("send", 5, { approveBefore: true }), step("design", 0), step("notify", 5)];

beforeEach(() => { vi.stubEnv("MILESTONE_EVIDENCE_GATE", "true"); });
afterEach(() => { vi.unstubAllEnvs(); });

describe("stageNeedsApproval", () => {
  it("one step asks for its whole stage, counted in the order of the runner", () => {
    expect([0, 1, 2].map((i) => stageNeedsApproval(plan, i))).toEqual([false, true, true]);
  });
  it("a plan that cannot be read needs one; a config that is not an object sets nothing", () => {
    expect(stageNeedsApproval("x", 0)).toBe(true);
    for (const config of ["approveBefore", ["approveBefore"], null]) expect(stageNeedsApproval([step("a", 0, config)], 0)).toBe(false);
  });
  it("switch off: never", () => {
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "1");
    expect(stageNeedsApproval(plan, 1)).toBe(false);
    expect(stageNeedsApproval("x", 0)).toBe(false);
  });
});

describe("what the approval is bound to", () => {
  const agent = { id: "a1", role: "dev", name: "Dev", systemPrompt: "p", tools: [], autonomy: "SUPERVISED" };
  const base = { tenantId: "t1", runId: "r1", attempt: 0, planVersion: 1, runInput: { topic: "x" }, stored: inRunnerOrder(plan), firstIndex: 1,
    earlier: [{ stepIndex: 0, output: { text: "done" } }], agents: [agent] };
  const hash = (more: object = {}) => computeActionHash(buildStageAction({ ...base, ...more } as never));
  it("the same content gives the same hash, any change another one", () => {
    expect(hash()).toBe(hash());
    const changed = [
      { tenantId: "t2" }, { runId: "r2" }, { attempt: 1 }, { planVersion: 2 }, { runInput: { topic: "y" } }, { firstIndex: 0 },
      { stored: inRunnerOrder([...plan, step("more", 6)]) }, { earlier: [{ stepIndex: 0, output: { text: "other" } }] }, { earlier: [] },
      { agents: [{ ...agent, systemPrompt: "q" }] }, { agents: [{ ...agent, tools: ["send_email"] }] }, { agents: [] },
    ].map(hash);
    expect(new Set([hash(), ...changed]).size).toBe(changed.length + 1);
  });
});

describe("assertGatesCanBeKept", () => {
  const code = (steps: unknown, type = "SEQUENTIAL") => {
    try { assertGatesCanBeKept(steps as never, type); return null; } catch (e) { return (e as { code?: string }).code; }
  };
  it("takes true, false and nothing; refuses the rest", () => {
    expect(code(undefined)).toBeNull();
    expect(code([step("a", 0), step("b", 1, { milestone: true, approveBefore: false }), step("c", 2, "odd"), null])).toBeNull();
    for (const v of ["yes", 1, null, {}]) expect(code([step("a", 0, { approveBefore: v })])).toBe("stage_gate_invalid");
    expect(code([step("a", 0, { milestone: true })], "HIERARCHICAL")).toBe("stage_gate_needs_order");
    expect(code([step("a", 0, { milestone: false })], "HIERARCHICAL")).toBeNull();
  });
  it("switch off: takes everything as before", () => {
    vi.stubEnv("MILESTONE_EVIDENCE_GATE", "");
    expect(code([step("a", 0, { approveBefore: "later" })], "HIERARCHICAL")).toBeNull();
  });
});
