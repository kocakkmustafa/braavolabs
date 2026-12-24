import { mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../lib/db", () => ({
  tenantTx: vi.fn(() => {
    throw new Error("no db in unit test");
  }),
}));

import {
  LATE_PIN,
  MAX_EVIDENCE_MS,
  MILESTONE_DIR,
  hierarchicalMilestoneRefusal,
  isMilestoneStep,
  milestoneKey,
  milestoneOutputSha256,
  milestonePlanSha256,
  pinMilestonePlan,
  requireMilestoneEvidence,
  type MilestoneGateDeps,
  type MilestoneRow,
} from "../milestone-evidence";
import { publish } from "../../../../../../scripts/milestone-verification.mjs";

const ON = { MILESTONE_EVIDENCE_GATE: "true" } as NodeJS.ProcessEnv;
const now = 1_800_000_000_000;
const completedAt = new Date(now - 60_000);
const output = { summary: "design done", files: ["a.md"] };
const steps = [
  { name: "plan", agentRole: "pm", order: 0, config: { milestone: true } },
  { name: "build", agentRole: "dev", order: 1 },
  { name: "build-b", agentRole: "dev", order: 1, config: { milestone: true } },
  { name: "ship", agentRole: "ops", order: 2 },
];
const input = (over: Record<string, unknown> = {}) => ({
  tenantId: "tenant",
  companyId: "company",
  runId: "run1",
  ownerUserId: "owner",
  planVersion: 2,
  steps,
  stepIndex: 1,
  stepName: "build",
  ...over,
});
const good = {
  tenantId: "tenant",
  companyId: "company",
  runId: "run1",
  stepIndex: 0,
  planVersion: 2,
  outputSha256: milestoneOutputSha256(output),
  evidenceSha256: "e".repeat(64),
  verifierId: "reviewer",
  verdict: "pass",
  issuedAt: now - 1000,
  expiresAt: now + 60_000,
};
const row: MilestoneRow = { status: "COMPLETED", output, completedAt, agentId: "agent1", completedOutputs: [output] };

const planHash = (plan: Array<{ order?: number }>) =>
  milestonePlanSha256(plan.map((s, i) => ({ s, order: s.order ?? i })).sort((a, b) => a.order - b.order).map((x) => x.s));

/** `pin`: the hash the run start stored; null = this run was never pinned. */
function deps(records: Record<number, unknown>, rows: Record<number, MilestoneRow | null> = { 0: row, 2: row }, pin: string | null = planHash(steps)) {
  const paths: string[] = [];
  const d: MilestoneGateDeps = {
    latestRow: async (_run, index) => rows[index] ?? null,
    pinnedPlan: async (_run, _tenant, candidate) => pin ?? candidate,
    read: async (path) => {
      paths.push(path);
      const hit = Object.entries(records).find(
        ([i]) => path === `${MILESTONE_DIR}/${milestoneKey("tenant", "company", "run1", Number(i))}.json`,
      );
      if (!hit) throw new Error("ENOENT");
      return typeof hit[1] === "string" ? hit[1] : JSON.stringify(hit[1]);
    },
    now: () => now,
  };
  return { d, paths };
}

describe("AJS-09 milestone evidence gate", () => {
  it("OFF: reads nothing and lets every stage run", async () => {
    const { d, paths } = deps({});
    const latest = vi.spyOn(d, "latestRow");
    expect(await requireMilestoneEvidence(input(), d, {} as NodeJS.ProcessEnv)).toEqual({ proceed: true });
    expect(await requireMilestoneEvidence(input(), d, { MILESTONE_EVIDENCE_GATE: "1" } as NodeJS.ProcessEnv)).toEqual({ proceed: true });
    expect(paths).toEqual([]);
    expect(latest).not.toHaveBeenCalled();
  });

  it("marks milestones fail-closed, never on an explicit no", () => {
    for (const v of [true, 1, "true", "yes", "TRUE", {}, "x"]) expect(isMilestoneStep({ milestone: v })).toBe(true);
    for (const v of [undefined, null, false, 0, "", "false", " no ", "0"]) expect(isMilestoneStep({ milestone: v })).toBe(false);
    expect(isMilestoneStep(undefined)).toBe(false);
    expect(isMilestoneStep([])).toBe(false);
  });

  it("the milestone's own stage and the first stage run without evidence", async () => {
    const { d } = deps({});
    expect(await requireMilestoneEvidence(input({ stepIndex: 0, stepName: "plan" }), d, ON)).toEqual({ proceed: true });
    // build-b shares order 1 with build: same stage, not blocked by itself, only by order-0 "plan"
    expect((await requireMilestoneEvidence(input({ stepIndex: 2, stepName: "build-b" }), d, ON)).proceed).toBe(false);
  });

  it("a later stage waits without evidence and runs with a matching independent record", async () => {
    expect(await requireMilestoneEvidence(input(), deps({}).d, ON)).toEqual({
      proceed: false,
      waiting: true,
      milestone: "plan",
      message: expect.stringContaining('Milestone "plan" has no independent evidence'),
    });
    expect(await requireMilestoneEvidence(input(), deps({ 0: good }).d, ON)).toEqual({ proceed: true });
  });

  it("every earlier milestone needs its own record (order 2 needs plan and build-b)", async () => {
    const ship = input({ stepIndex: 3, stepName: "ship" });
    const r = await requireMilestoneEvidence(ship, deps({ 0: good }).d, ON);
    expect(r).toEqual({ proceed: false, waiting: true, milestone: "build-b", message: expect.stringContaining('"build-b"') });
    expect(await requireMilestoneEvidence(ship, deps({ 0: good, 2: { ...good, stepIndex: 2 } }).d, ON)).toEqual({ proceed: true });
  });

  it.each([
    ["changed output (rerun)", { outputSha256: milestoneOutputSha256({ ...output, summary: "other" }) }],
    ["other plan version", { planVersion: 3 }],
    ["other run", { runId: "run2" }],
    ["other company", { companyId: "other" }],
    ["other tenant", { tenantId: "other" }],
    ["other step", { stepIndex: 1 }],
    ["owner verifies", { verifierId: "owner" }],
    ["worker agent verifies", { verifierId: "agent1" }],
    ["issued before the result", { issuedAt: completedAt.getTime() - 1 }],
    ["issued in the future", { issuedAt: now + 1 }],
    ["expired", { expiresAt: now }],
    ["too long validity", { issuedAt: now - 1000, expiresAt: now - 1000 + MAX_EVIDENCE_MS + 1 }],
    ["fail verdict", { verdict: "fail" }],
    ["extra field", { revoked: true }],
    ["short evidence digest", { evidenceSha256: "e" }],
  ])("rejects %s", async (_label, patch) => {
    expect((await requireMilestoneEvidence(input(), deps({ 0: { ...good, ...patch } }).d, ON)).proceed).toBe(false);
  });

  it.each([
    ["no row", null],
    ["row not completed", { ...row, status: "RUNNING" }],
    ["completed row without time", { ...row, completedAt: null }],
  ])("rejects when the milestone result is %s", async (_label, latest) => {
    expect((await requireMilestoneEvidence(input(), deps({ 0: good }, { 0: latest as MilestoneRow | null }).d, ON)).proceed).toBe(false);
  });

  it("garbage, unreadable and revoked records fail closed", async () => {
    expect((await requireMilestoneEvidence(input(), deps({ 0: "not json" }).d, ON)).proceed).toBe(false);
    const { d } = deps({ 0: good });
    expect((await requireMilestoneEvidence(input(), d, ON)).proceed).toBe(true);
    d.read = async () => {
      throw new Error("ENOENT");
    };
    expect((await requireMilestoneEvidence(input(), d, ON)).proceed).toBe(false);
  });

  it("the stored pipeline decides: a caller's step that is not at this position is refused", async () => {
    const { d } = deps({ 0: good });
    expect((await requireMilestoneEvidence(input({ stepName: "ship" }), d, ON)).proceed).toBe(false);
    expect((await requireMilestoneEvidence(input({ stepIndex: 9 }), d, ON)).proceed).toBe(false);
    expect((await requireMilestoneEvidence(input({ steps: null }), d, ON)).proceed).toBe(false);
  });

  it("orders like the runner: a missing order falls back to the array index", async () => {
    const legacy = [{ name: "a", config: { milestone: true } }, { name: "b" }];
    expect((await requireMilestoneEvidence(input({ steps: legacy, stepName: "b" }), deps({}, undefined, planHash(legacy)).d, ON)).proceed).toBe(false);
    expect((await requireMilestoneEvidence(input({ steps: legacy, stepName: "b" }), deps({ 0: good }, undefined, planHash(legacy)).d, ON)).proceed).toBe(true);
  });
});

describe("AJS-09 run plan pin and result set", () => {
  it("an edited plan (milestone removed) keeps later stages closed for the pinned run", async () => {
    const pinned = milestonePlanSha256([...steps].sort((a, b) => a.order - b.order));
    const edited = steps.map((s) => (s.name === "plan" ? { ...s, config: { milestone: false } } : s));
    const { d } = deps({ 0: good }, undefined, pinned);
    expect(await requireMilestoneEvidence(input(), d, ON)).toEqual({ proceed: true });
    const r = await requireMilestoneEvidence(input({ steps: edited }), d, ON);
    expect(r).toEqual({ proceed: false, message: expect.stringContaining("changed while the run") });
  });

  it("a step only compares: it never creates the pin, and is refused when there is none or it cannot be read", async () => {
    const { d } = deps({ 0: good });
    const spy = vi.spyOn(d, "pinnedPlan");
    expect((await requireMilestoneEvidence(input(), d, ON)).proceed).toBe(true);
    expect(spy).toHaveBeenCalledWith("run1", "tenant", null);
    expect(await requireMilestoneEvidence(input(), deps({ 0: good }, undefined, null).d, ON)).toEqual({
      proceed: false, message: expect.stringContaining("started before its milestones"),
    });
    d.pinnedPlan = async () => {
      throw new Error("db down");
    };
    expect((await requireMilestoneEvidence(input(), d, ON)).proceed).toBe(false);
  });

  it("another completed result of the milestone with a different output keeps the stage closed", async () => {
    const two = { ...row, completedOutputs: [output, { summary: "older, unverified" }] };
    expect((await requireMilestoneEvidence(input(), deps({ 0: good }, { 0: two }).d, ON)).proceed).toBe(false);
    const same = { ...row, completedOutputs: [output, { ...output }] };
    expect((await requireMilestoneEvidence(input(), deps({ 0: good }, { 0: same }).d, ON)).proceed).toBe(true);
  });

  it("a row read failure fails closed instead of throwing", async () => {
    const { d } = deps({ 0: good });
    d.latestRow = async () => {
      throw new Error("db down");
    };
    expect((await requireMilestoneEvidence(input(), d, ON)).proceed).toBe(false);
  });
});

describe("AJS-09 plans without milestones", () => {
  it("are not pinned and edits to them are not refused", async () => {
    const plain = [
      { name: "a", agentRole: "x", order: 0 },
      { name: "b", agentRole: "y", order: 1 },
    ];
    const { d } = deps({}, undefined, null);
    const spy = vi.spyOn(d, "pinnedPlan");
    expect(await requireMilestoneEvidence(input({ steps: plain, stepName: "b" }), d, ON)).toEqual({ proceed: true });
    expect(spy).toHaveBeenCalledWith("run1", "tenant", null);
  });
});

describe("AJS-09 b pin at run start, late pin, hierarchical refusal", () => {
  const run = { runId: "run1", tenantId: "tenant" };
  const plain = [{ name: "a", order: 0 }];

  it("run start pins the same hash the step gate compares; OFF touches nothing", async () => {
    const pinnedPlan = vi.fn(async (_r: string, _t: string, c: string | null) => c);
    expect(await pinMilestonePlan({ ...run, steps }, { pinnedPlan }, ON)).toEqual({ proceed: true });
    expect(pinnedPlan).toHaveBeenCalledWith("run1", "tenant", milestonePlanSha256([...steps].sort((a, b) => a.order - b.order)));
    pinnedPlan.mockClear();
    expect(await pinMilestonePlan({ ...run, steps }, { pinnedPlan }, {} as NodeJS.ProcessEnv)).toEqual({ proceed: true });
    expect(await hierarchicalMilestoneRefusal({ ...run, steps }, { pinnedPlan }, {} as NodeJS.ProcessEnv)).toBeNull();
    expect(pinnedPlan).not.toHaveBeenCalled();
  });

  it("a late pin is refused at run start and at the step gate, even with matching evidence", async () => {
    const { d } = deps({ 0: good }, undefined, LATE_PIN);
    expect(await pinMilestonePlan({ ...run, steps }, d, ON)).toEqual({ proceed: false, message: expect.stringContaining("started before its milestones") });
    expect(await requireMilestoneEvidence(input(), d, ON)).toEqual({ proceed: false, message: expect.stringContaining("started before its milestones") });
  });

  it("run start refuses an unreadable plan; an unreadable pin throws, so the queue retries instead of failing the run", async () => {
    expect((await pinMilestonePlan({ ...run, steps: null }, deps({}).d, ON)).proceed).toBe(false);
    const broken = { pinnedPlan: async () => { throw new Error("db down"); } };
    await expect(pinMilestonePlan({ ...run, steps }, broken, ON)).rejects.toThrow("db down");
    await expect(hierarchicalMilestoneRefusal({ ...run, steps: plain }, broken, ON)).rejects.toThrow("db down");
  });

  it("hierarchical: refused with a milestone, with a pin, or with unreadable steps; allowed otherwise", async () => {
    const { d } = deps({}, undefined, null);
    expect(await hierarchicalMilestoneRefusal({ ...run, steps }, d, ON)).toContain("hierarchical");
    expect(await hierarchicalMilestoneRefusal({ ...run, steps: "x" }, d, ON)).toContain("could not read");
    expect(await hierarchicalMilestoneRefusal({ ...run, steps: [{ name: "a", config: { approveBefore: true } }] }, d, ON)).toContain("approval before a stage");
    expect(await hierarchicalMilestoneRefusal({ ...run, steps: plain }, deps({}, undefined, "a".repeat(64)).d, ON)).toContain("changed while the run");
    for (const ok of [plain, [], null]) expect(await hierarchicalMilestoneRefusal({ ...run, steps: ok }, d, ON)).toBeNull();
  });
});

describe("AJS-09 verifier script", () => {
  const snapshot = {
    id: "run1",
    planVersion: 2,
    ownerUserId: "owner",
    pipeline: { companyId: "company", steps },
    steps: [
      {
        id: "s-old",
        stepIndex: 0,
        status: "COMPLETED",
        output: { summary: "old" },
        agentId: "agent1",
        createdAt: new Date(now - 300_000).toISOString(),
        completedAt: new Date(now - 290_000).toISOString(),
      },
      {
        id: "s-new",
        stepIndex: 0,
        status: "COMPLETED",
        output,
        agentId: "agent1",
        createdAt: new Date(now - 120_000).toISOString(),
        completedAt: completedAt.toISOString(),
      },
    ],
  };
  async function setup(run: unknown = snapshot) {
    const dir = await mkdtemp(join(tmpdir(), "milestone-"));
    await writeFile(join(dir, "run.json"), JSON.stringify(run));
    await writeFile(join(dir, "evidence.txt"), "reviewed by a second person");
    return dir;
  }
  const args = (dir: string) => ["pass", "tenant", "company", "run1", "0", join(dir, "run.json"), join(dir, "evidence.txt")];

  it("publishes a record the API gate accepts for the newest result, and revoke removes it", async () => {
    const dir = await setup();
    const out = join(dir, "out");
    await (await import("node:fs/promises")).mkdir(out);
    expect(await publish(out, args(dir), "reviewer", () => now)).toBe(milestoneOutputSha256(output));
    const [file] = await readdir(out);
    expect(file).toBe(`${milestoneKey("tenant", "company", "run1", 0)}.json`);
    const d: MilestoneGateDeps = {
      latestRow: async () => row,
      pinnedPlan: async () => planHash(steps),
      read: (p) => readFile(p.replace(MILESTONE_DIR, out), "utf8"),
      now: () => now + 1000,
    };
    expect(await requireMilestoneEvidence(input(), d, ON)).toEqual({ proceed: true });
    await publish(out, ["revoke", "tenant", "company", "run1", "0"], "reviewer");
    expect(await readdir(out)).toEqual([]);
    expect((await requireMilestoneEvidence(input(), d, ON)).proceed).toBe(false);
  });

  it.each([
    ["the owner", "owner", snapshot],
    ["the worker agent", "agent1", snapshot],
    ["a non-milestone step", "reviewer", { ...snapshot, pipeline: { ...snapshot.pipeline, steps: [{ name: "plan", order: 0 }] } }],
    ["another run", "reviewer", { ...snapshot, id: "run2" }],
    ["another company", "reviewer", { ...snapshot, pipeline: { ...snapshot.pipeline, companyId: "x" } }],
    ["an unfinished result", "reviewer", { ...snapshot, steps: [{ ...snapshot.steps[1], status: "RUNNING" }] }],
  ])("refuses to publish for %s", async (_label, verifier, run) => {
    const dir = await setup(run);
    await expect(publish(dir, args(dir), verifier, () => now)).rejects.toThrow();
  });
});
