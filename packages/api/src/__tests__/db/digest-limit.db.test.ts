// SOH-09: digest frequency and cost bound to the shared limit, on a real
// PostgreSQL (owner and the restricted aicos_app role in CI). No provider,
// push or Redis: only the admission decision the scheduled tick consults.
import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed } from "./db-harness";
import { runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();

describe.skipIf(!hasTestDb)("SOH-09 digest admission on PostgreSQL", () => {
  const db = hasTestDb ? makeClient() : (null as never);
  const tenants: string[] = [];
  afterAll(async () => {
    if (!hasTestDb) return;
    await dropTenants(db, tenants);
    await db.$disconnect();
  });

  async function seed(label: string, config: Record<string, unknown> = { digest: true }): Promise<Seed> {
    const s = await seedTenant(db, `soh09-${label}`);
    tenants.push(s.tenantId);
    await db.pipeline.update({ where: { id: s.pipelineId }, data: { trigger: "SCHEDULED", schedule: "0 8 * * *", config: config as never } });
    return s;
  }
  async function decide(s: Seed, now = new Date()) {
    // As the tick worker does: system-scoped caller, admitDigest binds the tenant.
    const { admitDigest } = await import("../../modules/digest/digest-limit");
    return runWithoutTenant("test:soh-09", () => admitDigest(s, now));
  }
  async function scheduledRun(s: Seed, pipelineId = s.pipelineId, createdAt = new Date(), costUsd?: string) {
    await db.run.create({ data: { id: randomUUID(), pipelineId, tenantId: s.tenantId, workspaceId: s.companyId,
      status: "COMPLETED", trigger: "scheduled", createdAt, ...(costUsd ? { costUsd } : {}) } });
  }
  // A hold opens only against a RUNNING step (database trigger), then settles.
  async function hold(s: Seed, state: "open" | "settled", micros: bigint) {
    const agent = await db.agent.create({ data: { companyId: s.companyId, name: "a", role: "r", systemPrompt: "" } });
    const run = await db.run.create({ data: { id: randomUUID(), pipelineId: s.pipelineId, tenantId: s.tenantId,
      workspaceId: s.companyId, status: "RUNNING", trigger: "manual" } });
    const claimAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    const step = await db.runStep.create({ data: { runId: run.id, agentId: agent.id, name: "synthetic", stepIndex: 0,
      reasoning: "synthetic", status: "RUNNING", startedAt: claimAt } });
    const callId = randomUUID();
    await db.spendHold.create({ data: {
      tenantId: s.tenantId, callId, binding: randomUUID(), companyId: s.companyId, projectId: s.pipelineId,
      agentId: agent.id, runId: run.id, stepId: step.id, claimAt, model: "synthetic", keySource: "tenant",
      payer: "tenant", maximum: micros, state: "open",
    } });
    if (state === "settled") {
      await db.spendHold.update({ where: { tenantId_callId: { tenantId: s.tenantId, callId } }, data: { state: "settled", actual: micros } });
    }
  }

  it("a pipeline without the marker is untouched", async () => {
    const s = await seed("plain", {});
    expect(await decide(s)).toEqual({ kind: "not-digest" });
  });

  it("one digest per pipeline per 22 h, from durable run rows", async () => {
    const s = await seed("freq");
    expect(await decide(s)).toEqual({ kind: "admit", jobBudget: null });
    await scheduledRun(s, s.pipelineId, new Date(Date.now() - 21 * 3600_000));
    expect(await decide(s)).toMatchObject({ kind: "skip", reason: "digest_frequency" });
    // A manual run does not consume the digest slot; a run 23 h ago is outside the gap.
    const t = await seed("freq-old");
    await scheduledRun(t, t.pipelineId, new Date(Date.now() - 23 * 3600_000));
    await db.run.create({ data: { id: randomUUID(), pipelineId: t.pipelineId, tenantId: t.tenantId, workspaceId: t.companyId, status: "COMPLETED", trigger: "manual" } });
    expect(await decide(t)).toEqual({ kind: "admit", jobBudget: null });
  });

  it("company daily cap across its digest pipelines", async () => {
    const s = await seed("cap");
    for (let i = 0; i < 3; i++) {
      const p = await db.pipeline.create({ data: { id: randomUUID(), companyId: s.companyId, name: `d${i}`, trigger: "SCHEDULED",
        schedule: "0 8 * * *", steps: [] as never, config: { digest: true } as never } });
      await scheduledRun(s, p.id, new Date(Date.now() - 3600_000));
    }
    expect(await decide(s)).toMatchObject({ kind: "skip", reason: "digest_company_cap", details: { admittedToday: 3 } });
  });

  // Ticks in time order, `at` in ms after the first slot. An admitted one leaves its run row, as the tick worker does.
  const HOUR = 3600_000;
  async function days(label: string, digests: number, ticks: [pipeline: number, at: number][]) {
    const s = await seed(label, {});
    const ids: string[] = [];
    for (let i = 0; i < digests; i++) {
      ids.push((await db.pipeline.create({ data: { id: randomUUID(), companyId: s.companyId, name: `d${i}`, trigger: "SCHEDULED",
        schedule: "0 8 * * *", steps: [] as never, config: { digest: true } as never } })).id);
    }
    const first = Date.now() - 72 * HOUR;
    const seen: string[] = [];
    for (const [i, at] of ticks) {
      const when = new Date(first + at);
      const decided = await decide({ ...s, pipelineId: ids[i]! }, when);
      seen.push(decided.kind === "skip" ? decided.reason : decided.kind);
      if (decided.kind === "admit") await scheduledRun(s, ids[i]!, when);
    }
    return seen;
  }
  const admitted = (n: number) => Array.from({ length: n }, () => "admit");

  it("three daily digests at one time keep their slots on day 2, even a few milliseconds early", async () => {
    expect(await days("day2", 3, [[0, 20], [1, 30], [2, 40],
      [2, 24 * HOUR], [0, 24 * HOUR + 5], [1, 24 * HOUR + 10],
      [1, 48 * HOUR], [2, 48 * HOUR + 1], [0, 48 * HOUR + 2]])).toEqual(admitted(9));
  });

  it("three daily digests keep their slots spread over the day and after a 23-hour day", async () => {
    expect(await days("spread", 3, [[0, 0], [1, 8 * HOUR], [2, 23.5 * HOUR],
      [0, 24 * HOUR], [1, 32 * HOUR], [2, 47.5 * HOUR]])).toEqual(admitted(6));
    expect(await days("dst", 3, [[0, 0], [1, 10], [2, 20],
      [0, 23 * HOUR], [1, 23 * HOUR + 5], [2, 23 * HOUR + 10]])).toEqual(admitted(6));
  });

  it("a fourth digest on one day is refused, also late on a 25-hour day, and costs the others nothing", async () => {
    const cap = "digest_company_cap";
    expect(await days("fourth", 4, [[0, 0], [1, 6 * HOUR], [2, 12 * HOUR], [3, 23.5 * HOUR],
      [0, 24 * HOUR], [1, 30 * HOUR], [2, 36 * HOUR], [3, 47.5 * HOUR]])).toEqual([...admitted(3), cap, ...admitted(3), cap]);
    expect(await days("fourth-25h", 4, [[0, 0], [1, 6 * HOUR], [2, 12 * HOUR], [3, 24.5 * HOUR]])).toEqual([...admitted(3), cap]);
  });

  it("binds the run budget to the smallest remaining shared limit (tenant, company, audited project)", async () => {
    const s = await seed("budget", { digest: { maxCostUsd: 4 }, monthlyBudgetUsd: 3 });
    await db.tenant.update({ where: { id: s.tenantId }, data: { monthlyBudgetUsd: "10.00" } });
    await db.company.update({ where: { id: s.companyId }, data: { config: { monthlyBudgetUsd: 5 } } });
    await db.activityLog.create({ data: { tenantId: s.tenantId, actor: randomUUID(), action: "pipeline.budget.update",
      resource: "pipeline", resourceId: s.pipelineId, details: { monthlyBudgetUsd: 3 } } });
    await hold(s, "settled", 1_000_000n);
    await hold(s, "open", 500_000n);
    // project 3 - 1.5 = 1.5 is the smallest room (digest ceiling 4, company 3.5, tenant 8.5)
    expect(await decide(s)).toEqual({ kind: "admit", jobBudget: { maxUsd: 1.5 } });
  });

  it("fails closed on a project budget stored without its audited setter", async () => {
    const s = await seed("unaudited", { digest: true, monthlyBudgetUsd: 3 });
    expect(await decide(s)).toMatchObject({ kind: "skip", reason: "digest_budget_unreadable" });
  });

  it("skips once the tenant limit is spent, counting legacy run cost", async () => {
    const s = await seed("spent");
    await db.tenant.update({ where: { id: s.tenantId }, data: { monthlyBudgetUsd: "1.00" } });
    // Legacy cost on another (non-digest) pipeline of the tenant, this month.
    const other = await db.pipeline.create({ data: { id: randomUUID(), companyId: s.companyId, name: "other", trigger: "MANUAL", steps: [] as never } });
    await scheduledRun(s, other.id, new Date(), "1.000000");
    expect(await decide(s)).toMatchObject({ kind: "skip", reason: "digest_budget_exhausted", details: { level: "tenant" } });
  });

  it("a limit of 0 means paid calls OFF: the digest is skipped", async () => {
    const s = await seed("zero");
    await db.company.update({ where: { id: s.companyId }, data: { config: { monthlyBudgetUsd: 0 } } });
    expect(await decide(s)).toMatchObject({ kind: "skip", reason: "digest_budget_exhausted", details: { level: "company" } });
  });

  it("another tenant's spend and runs never count", async () => {
    const a = await seed("iso-a");
    const b = await seed("iso-b");
    await db.tenant.update({ where: { id: a.tenantId }, data: { monthlyBudgetUsd: "2.00" } });
    await hold(b, "settled", 5_000_000n);
    await scheduledRun(b, b.pipelineId, new Date(), "5.000000");
    expect(await decide(a)).toEqual({ kind: "admit", jobBudget: { maxUsd: 2.0 } });
  });
});
