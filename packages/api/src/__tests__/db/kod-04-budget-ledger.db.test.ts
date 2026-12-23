// KOD-04 (BRA-466): the budget answers a client-side repair decides on, over HTTP on a real PostgreSQL.
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed } from "./db-harness";

bindEnvToTestDb();
const M = 1_000_000n;

describe.skipIf(!hasTestDb)("KOD-04 budget ledger", () => {
  const db = makeClient();
  const tenants: string[] = [];
  let base = "", close = () => {};
  let a: Seed, other: Seed, agentId: string, admin: string, member: string, outsider: string, stranger: string;

  const user = async (tenantId: string, companyId: string | null, role: "ADMIN" | "MEMBER") => {
    const id = randomUUID();
    await db.user.create({ data: { id, tenantId, email: `${id}@example.invalid`, role } });
    if (companyId) await db.companyMember.create({ data: { tenantId, userId: id, companyId, role: "MEMBER" } });
    return id;
  };
  const call = async (userId: string, tenantId: string, method: string, path: string, body?: unknown) => {
    const signed = jwt.sign({ userId, tenantId, role: userId === admin ? "ADMIN" : "MEMBER" }, process.env.JWT_SECRET!, { expiresIn: "5m" });
    const res = await fetch(`${base}${path}`, { method, headers: { authorization: `Bearer ${signed}`, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    return { status: res.status, body: await res.json() as any };
  };
  const report = (companyId: string, cost: bigint | null, agent: string | null = null) => db.usageReport.create({ data: {
    tenantId: a.tenantId, callId: randomUUID(), binding: randomUUID(), companyId, agentId: agent, route: "tenant-key", provider: "ANTHROPIC",
    model: "claude-haiku-4-5", inputTokens: 1n, outputTokens: 1n, costMicros: cost, reportedAt: new Date() } });

  beforeAll(async () => {
    a = await seedTenant(db, "kod04");
    other = await seedTenant(db, "kod04b");
    tenants.push(a.tenantId, other.tenantId);
    agentId = (await db.agent.create({ data: { companyId: a.companyId, name: "coder", role: "coder", systemPrompt: "" } })).id;
    admin = await user(a.tenantId, a.companyId, "ADMIN");
    member = await user(a.tenantId, a.companyId, "MEMBER");
    outsider = await user(a.tenantId, null, "MEMBER");
    stranger = await user(other.tenantId, other.companyId, "MEMBER");
    const [{ companyRouter }, { agentBudgetRouter }, { errorHandler }] = await Promise.all([import("../../modules/company/router"),
      import("../../modules/spend-cap/agent-budget-router"), import("../../middleware/error")]);
    const app = express();
    app.use(express.json());
    app.use("/companies", companyRouter);
    app.use("/agents", agentBudgetRouter);
    app.use(errorHandler);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    close = () => { server.close(); };
  }, 60_000);
  afterAll(async () => { close(); await dropTenants(db, tenants); await db.$disconnect(); });

  it("adds runs, holds and reported client spend per company, tenant and agent, and names unknown costs", async () => {
    const second = await db.company.create({ data: { tenantId: a.tenantId, name: "second", slug: `kod04-${randomUUID()}` } });
    const priced = await seedRun(db, a, "COMPLETED");
    await db.run.update({ where: { id: priced }, data: { costUsd: "1.500000" } });
    await db.runStep.create({ data: { runId: priced, agentId, stepIndex: 0, name: "s", reasoning: "r", status: "COMPLETED", costUsd: "0.400000" } });
    const unpriced = await seedRun(db, a, "FAILED");
    await db.runStep.create({ data: { runId: unpriced, agentId, stepIndex: 0, name: "s", reasoning: "r", status: "FAILED" } });
    await seedRun(db, a, "FAILED"); // never reached a step
    const running = await seedRun(db, a, "RUNNING");
    await db.run.update({ where: { id: running }, data: { costUsd: "0" } });
    const claimAt = new Date();
    const step = await db.runStep.create({ data: { runId: running, agentId, stepIndex: 0, name: "s", reasoning: "r", status: "RUNNING", startedAt: claimAt } });
    await db.spendHold.create({ data: { tenantId: a.tenantId, callId: randomUUID(), binding: "b", companyId: a.companyId, projectId: a.pipelineId,
      agentId, runId: running, stepId: step.id, claimAt, model: "m", keySource: "tenant", payer: "tenant", maximum: 2n * M, state: "open" } });
    const step0 = (runId: string) => db.runStep.create({ data: { runId, agentId, stepIndex: 0, name: "s", reasoning: "r", status: "COMPLETED" } });
    const action = `pca_${randomUUID()}`; // an action on a person's computer calls no model
    await db.run.create({ data: { id: action, pipelineId: a.pipelineId, status: "COMPLETED" } });
    await step0(action);
    const held = await seedRun(db, a, "RUNNING"); // its call is counted by its hold
    const heldStep = await db.runStep.create({ data: { runId: held, agentId, stepIndex: 0, name: "s", reasoning: "r", status: "RUNNING", startedAt: claimAt } });
    await db.spendHold.create({ data: { tenantId: a.tenantId, callId: randomUUID(), binding: "b", companyId: a.companyId, projectId: a.pipelineId,
      agentId, runId: held, stepId: heldStep.id, claimAt, model: "m", keySource: "tenant", payer: "tenant", maximum: 100_000n, state: "open" } });
    const firstStep = await seedRun(db, a, "RUNNING"); // its cost is written when the step ends
    await db.runStep.create({ data: { runId: firstStep, agentId, stepIndex: 0, name: "s", reasoning: "r", status: "RUNNING" } });
    const secondPipeline = await db.pipeline.create({ data: { companyId: second.id, name: "p2" } });
    const secondAgent = await db.agent.create({ data: { companyId: second.id, name: "coder", role: "coder", systemPrompt: "" } });
    const elsewhere = await db.run.create({ data: { pipelineId: secondPipeline.id, status: "FAILED" } });
    await db.runStep.create({ data: { runId: elsewhere.id, agentId: secondAgent.id, stepIndex: 0, name: "s", reasoning: "r", status: "FAILED" } });
    await report(a.companyId, 250_000n);
    await report(a.companyId, 50_000n, agentId);
    await report(second.id, 100_000n);
    await db.tenant.update({ where: { id: a.tenantId }, data: { monthlyBudgetUsd: "40.00" } });
    expect((await call(admin, a.tenantId, "PATCH", `/companies/${a.companyId}/budget`, { monthlyBudgetUsd: 20 })).status).toBe(200);

    const plain = await call(member, a.tenantId, "GET", `/companies/${a.companyId}/budget/projects`);
    expect(plain.status).toBe(200);
    expect(Object.keys(plain.body).sort()).toEqual(["budget", "companyId", "month", "projects", "totalSpentUsd"]);
    const seen = await call(member, a.tenantId, "GET", `/companies/${a.companyId}/budget/projects?ledger=1`);
    expect(seen.status).toBe(200);
    const { ledger, ...rest } = seen.body;
    expect(rest).toEqual(plain.body);
    expect(ledger).toEqual({ version: "budget-ledger-v1", month: seen.body.month, unknownCostCalls: 0,
      company: { limitReadable: true, limitUsd: 20, spentUsd: "3.900000", unpricedRuns: 1 },
      tenant: { limitReadable: true, limitUsd: 40, spentUsd: "4.000000", unpricedRuns: 2 } });

    const none = await call(member, a.tenantId, "GET", `/agents/${agentId}/budget`);
    expect(none.status).toBe(200);
    expect(none.body.ledger.agent).toEqual({ limitReadable: true, limitUsd: null, spentUsd: "2.550000", unpricedRuns: 1 });
    expect((await call(member, a.tenantId, "PATCH", `/agents/${agentId}/budget`, { monthlyBudgetUsd: 3 })).status).toBe(403);
    expect((await call(admin, a.tenantId, "PATCH", `/agents/${agentId}/budget`, { monthlyBudgetUsd: 3 })).status).toBe(200);
    expect((await call(member, a.tenantId, "GET", `/agents/${agentId}/budget`)).body.ledger).toMatchObject({
      company: { limitUsd: 20 }, tenant: { limitUsd: 40 }, agent: { limitReadable: true, limitUsd: 3, spentUsd: "2.550000", unpricedRuns: 1 } });

    // Once a step has ended without a cost the run counts, also while it goes on.
    await db.runStep.updateMany({ where: { runId: firstStep }, data: { status: "COMPLETED" } });
    expect((await call(member, a.tenantId, "GET", `/agents/${agentId}/budget`)).body.ledger).toMatchObject({ company: { unpricedRuns: 2 }, tenant: { unpricedRuns: 3 } });

    await report(second.id, null);
    expect((await call(member, a.tenantId, "GET", `/agents/${agentId}/budget`)).body.ledger.unknownCostCalls).toBe(1);
  });

  it("names a stored limit it cannot trust instead of showing none", async () => {
    await db.agent.update({ where: { id: agentId }, data: { monthlyBudgetUsd: "9.00" } }); // not by the setter
    expect((await call(member, a.tenantId, "GET", `/agents/${agentId}/budget`)).body.ledger.agent).toMatchObject({ limitReadable: false, limitUsd: null });
    await db.company.update({ where: { id: a.companyId }, data: { config: { monthlyBudgetUsd: "20" } } });
    const seen = (await call(member, a.tenantId, "GET", `/companies/${a.companyId}/budget/projects?ledger=1`)).body;
    expect(seen.ledger.company).toMatchObject({ limitUsd: null, limitReadable: false });
  });

  it("answers 404 to a person outside the company and to another tenant", async () => {
    expect((await call(outsider, a.tenantId, "GET", `/agents/${agentId}/budget`)).status).toBe(404);
    expect((await call(stranger, other.tenantId, "GET", `/agents/${agentId}/budget`)).status).toBe(404);
    for (const query of ["", "?ledger=1"])
      expect((await call(stranger, other.tenantId, "GET", `/companies/${a.companyId}/budget/projects${query}`)).status).toBe(404);
    const refused = await call(outsider, a.tenantId, "GET", `/companies/${a.companyId}/budget/projects?ledger=1`);
    expect(refused.status).toBe(404);
    expect(refused.body.ledger).toBeUndefined();
  });
});
