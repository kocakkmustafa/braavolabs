/**
 * AJS-09 (BRA-416): the milestone gate reads the milestone step's NEWEST row of THIS run on real Postgres,
 * tenant-scoped (as the schema owner and, in CI's second pass, as the restricted runtime role aicos_app under RLS).
 * A record for an older result, another tenant's id or a rerun that is not finished never lets a later stage run.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();

const d = hasTestDb ? describe : describe.skip;
const ON = { MILESTONE_EVIDENCE_GATE: "true" } as NodeJS.ProcessEnv;

d("AJS-09: milestone evidence gate on real Postgres", () => {
  let db: PrismaClient;
  let a: Seed;
  let b: Seed;
  let gate: typeof import("../../modules/pipeline/milestone-evidence");
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let runWithoutTenant: typeof import("../../lib/tenant-context").runWithoutTenant;
  const steps = [
    { name: "design", agentRole: "pm", order: 0, config: { milestone: true } },
    { name: "build", agentRole: "dev", order: 1 },
  ];

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    a = await seedTenant(db, "ajs09a");
    b = await seedTenant(db, "ajs09b");
    gate = await import("../../modules/pipeline/milestone-evidence");
    ({ runWithTenant, runWithoutTenant } = await import("../../lib/tenant-context"));
  });
  afterAll(async () => {
    await dropTenants(db, [a.tenantId, b.tenantId]);
    await db.$disconnect();
  });

  const pinAt = (runId: string, plan: unknown[] = steps) =>
    runWithTenant(a.tenantId, () => gate.pinMilestonePlan({ runId, tenantId: a.tenantId, steps: plan }, gate.defaultMilestoneDeps, ON));
  const pinRows = (runId: string) =>
    db.activityLog.findMany({ where: { tenantId: a.tenantId, resourceId: runId, action: "run.milestone_plan_pinned" } });

  async function setup(pinned = true) {
    const runId = await seedRun(db, a, "RUNNING");
    // The runner pins before the first step.
    if (pinned) expect(await pinAt(runId)).toEqual({ proceed: true });
    const t0 = Date.now() - 600_000;
    const base = { runId, stepIndex: 0, name: "design", reasoning: "r", input: {} as never };
    await db.runStep.create({
      data: { ...base, status: "FAILED", output: { v: "old" }, createdAt: new Date(t0), completedAt: new Date(t0 + 1000) },
    });
    const newest = await db.runStep.create({
      data: { ...base, status: "COMPLETED", output: { v: "new" }, createdAt: new Date(t0 + 60_000), completedAt: new Date(t0 + 61_000) },
    });
    return { runId, newest };
  }

  function check(runId: string, tenantId: string, records: Map<number, unknown>, plan: unknown[] = steps) {
    const deps = {
      ...gate.defaultMilestoneDeps,
      read: async (path: string) => {
        for (const [i, r] of records) {
          if (path.endsWith(`/${gate.milestoneKey(a.tenantId, a.companyId, runId, i)}.json`)) return JSON.stringify(r);
        }
        throw new Error("ENOENT");
      },
    };
    const input = {
      tenantId,
      companyId: a.companyId,
      runId,
      ownerUserId: "owner",
      planVersion: 1,
      steps: plan,
      stepIndex: 1,
      stepName: "build",
    };
    return runWithTenant(tenantId, () => gate.requireMilestoneEvidence(input, deps, ON));
  }

  const recordFor = (runId: string, output: unknown, completedAt: Date) => ({
    tenantId: a.tenantId,
    companyId: a.companyId,
    runId,
    stepIndex: 0,
    planVersion: 1,
    outputSha256: gate.milestoneOutputSha256(output),
    evidenceSha256: "e".repeat(64),
    verifierId: "reviewer",
    verdict: "pass",
    issuedAt: completedAt.getTime() + 1000,
    expiresAt: Date.now() + 60_000,
  });

  it("evidence for the newest result lets the next stage run; evidence for the older (failed) result does not", async () => {
    const { runId, newest } = await setup();
    expect(await check(runId, a.tenantId, new Map([[0, recordFor(runId, { v: "new" }, newest.completedAt!)]]))).toEqual({ proceed: true });
    expect((await check(runId, a.tenantId, new Map([[0, recordFor(runId, { v: "old" }, newest.completedAt!)]]))).proceed).toBe(false);
    expect((await check(runId, a.tenantId, new Map())).proceed).toBe(false);
  });

  it("another tenant cannot read the row, so the stage stays closed even with a matching file", async () => {
    const { runId, newest } = await setup();
    const rec = recordFor(runId, { v: "new" }, newest.completedAt!);
    expect(await runWithTenant(b.tenantId, () => gate.defaultMilestoneDeps.latestRow(runId, 0, b.tenantId))).toBeNull();
    expect((await check(runId, b.tenantId, new Map([[0, rec]]))).proceed).toBe(false);
  });

  it("concurrent first pins of two plan versions leave one pin; only that version may proceed", async () => {
    const edited = steps.map((s) => (s.name === "build" ? { ...s, agentRole: "other" } : s));
    for (let round = 0; round < 5; round++) {
      const runId = await seedRun(db, a, "RUNNING");
      const plans = Array.from({ length: 8 }, (_, i) => (i % 2 ? edited : steps));
      const results = await Promise.all(plans.map((p) => pinAt(runId, p)));
      const pins = await pinRows(runId);
      expect(pins).toHaveLength(1);
      const winner = (pins[0]!.details as { planSha256: string }).planSha256;
      expect(results.map((r) => r.proceed)).toEqual(plans.map((p) => gate.milestonePlanSha256(p) === winner));
    }
  });

  it("a run that already has steps is never pinned late: its later stages stay closed even with evidence", async () => {
    const { runId, newest } = await setup(false);
    const rec = new Map([[0, recordFor(runId, { v: "new" }, newest.completedAt!)]]);
    expect(await pinAt(runId)).toEqual({ proceed: false, message: expect.stringContaining("started before its milestones") });
    expect((await check(runId, a.tenantId, rec)).proceed).toBe(false);
    expect(await pinRows(runId)).toEqual([]);
    // Without milestones the same run is not concerned.
    expect(await pinAt(runId, [{ name: "a", order: 0 }])).toEqual({ proceed: true });
  });

  it("the worker's system scope pins and compares the same way, inside the run's tenant only", async () => {
    const runId = await seedRun(db, a, "RUNNING");
    const pin = (tenantId: string, plan: unknown[] = steps) =>
      runWithoutTenant("test: pipeline worker", () => gate.pinMilestonePlan({ runId, tenantId, steps: plan }, gate.defaultMilestoneDeps, ON));
    expect(await pin(a.tenantId)).toEqual({ proceed: true });
    expect(await pin(a.tenantId)).toEqual({ proceed: true });
    expect((await pin(a.tenantId, [...steps, { name: "x", order: 2 }])).proceed).toBe(false);
    expect(await pinRows(runId)).toHaveLength(1);
    expect(await runWithTenant(b.tenantId, () => gate.defaultMilestoneDeps.pinnedPlan(runId, b.tenantId, null))).toBeNull();
  });

  it("two pins that disagree are unreadable: nothing may proceed", async () => {
    const { runId } = await setup();
    await db.activityLog.create({
      data: { tenantId: a.tenantId, actor: "system", action: "run.milestone_plan_pinned", resource: "run", resourceId: runId, details: { planSha256: "f".repeat(64) } },
    });
    expect((await pinAt(runId)).proceed).toBe(false);
  });

  it("a hierarchical run is refused once pinned, and allowed when neither pinned nor carrying a milestone", async () => {
    const { runId } = await setup();
    const free = await seedRun(db, a, "RUNNING");
    const refusal = (id: string) =>
      runWithTenant(a.tenantId, () => gate.hierarchicalMilestoneRefusal({ runId: id, tenantId: a.tenantId, steps: [] }, gate.defaultMilestoneDeps, ON));
    expect(await refusal(runId)).toContain("changed while the run");
    expect(await refusal(free)).toBeNull();
  });

  it("the run-start pin in activity_log holds; an edit afterwards keeps the next stage closed", async () => {
    const { runId, newest } = await setup();
    const rec = new Map([[0, recordFor(runId, { v: "new" }, newest.completedAt!)]]);
    expect(await check(runId, a.tenantId, rec)).toEqual({ proceed: true });
    const pins = await db.activityLog.findMany({ where: { tenantId: a.tenantId, resourceId: runId, action: "run.milestone_plan_pinned" } });
    expect(pins).toHaveLength(1);
    expect(await check(runId, a.tenantId, rec)).toEqual({ proceed: true });
    const edited = steps.map((s) => (s.name === "design" ? { ...s, config: { milestone: false } } : s));
    expect((await check(runId, a.tenantId, rec, edited)).proceed).toBe(false);
    expect(await db.activityLog.count({ where: { tenantId: a.tenantId, resourceId: runId, action: "run.milestone_plan_pinned" } })).toBe(1);
  });

  it("an older completed result with another output keeps the next stage closed", async () => {
    const { runId, newest } = await setup();
    await db.runStep.create({
      data: {
        runId,
        stepIndex: 0,
        name: "design",
        reasoning: "r",
        input: {} as never,
        status: "COMPLETED",
        output: { v: "other" },
        createdAt: new Date(Date.now() - 900_000),
        completedAt: new Date(Date.now() - 899_000),
      },
    });
    // the newest row is verified, but the runner could hand the older unverified result to the next stage
    expect((await check(runId, a.tenantId, new Map([[0, recordFor(runId, { v: "new" }, newest.completedAt!)]]))).proceed).toBe(false);
  });

  it("a rerun of the milestone that is not finished closes the stage again", async () => {
    const { runId, newest } = await setup();
    const rec = recordFor(runId, { v: "new" }, newest.completedAt!);
    await db.runStep.create({
      data: { runId, stepIndex: 0, name: "design", reasoning: "r", input: {} as never, status: "RUNNING", createdAt: new Date() },
    });
    expect((await check(runId, a.tenantId, new Map([[0, rec]]))).proceed).toBe(false);
  });
});
