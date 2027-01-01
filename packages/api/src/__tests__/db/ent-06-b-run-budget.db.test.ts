/**
 * ENT-06 b (BRA-489): the source of runs.budget_usd (RUN_BUDGET_SOURCE) and route-level parity. Real Postgres and Redis, the
 * real HTTP routers, the real executeTool; a fake MCP transport (no request leaves). Runs as the schema owner and as aicos_app.
 *
 *   R1  flags off: a run started by POST /pipelines/:id/run, POST /jobs/start and a signed POST /hooks/:slug/:event gets no
 *       budget, no run.budget row and the same refusal of a paid connector tool and of a reference paid tool
 *   R2  flag on: a budgeted job gets the approval card for both tools alike; a webhook run stays refused alike
 *   R5  the monthly limits are read again before a paid tool and before a step (ENT-06 e); step reruns
 *   R3  admission: narrowing, exhausted and unreadable limits (nothing written, quota returned), concurrency, tenant isolation
 */
import { createHmac, randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import express from "express";
import jwt from "jsonwebtoken";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed, forgetSpend, waitOutMonthEnd } from "./db-harness";

bindEnvToTestDb();
const wire = vi.hoisted(() => vi.fn());
vi.mock("../../lib/mcp", () => ({ callTool: wire }));
const TIERS = vi.hoisted(() => ({ paid: true }));
vi.mock("../../modules/agent/tool-policy-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/tool-policy-config")>();
  // the real table has paid:false on every plan (a founder decision): open here, one test uses the real one
  const tiers = new Proxy(actual.TOOL_TIERS_BY_PLAN as object, {
    get: (t, k) => (TIERS.paid && (k === "INDIVIDUAL" || k === "TEAM") ? { ...((t as Record<string, object>)[k as string]), paid: true } : (t as Record<string, unknown>)[k as string]),
  });
  return { ...actual, TOOL_TIERS_BY_PLAN: tiers };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn().mockResolvedValue(undefined) }));
vi.mock("../../modules/pipeline/runner", () => ({ enqueueRun: vi.fn(async () => "synthetic"), registerSchedule: vi.fn(), removeSchedule: vi.fn() }));
vi.mock("../../middleware/rateLimit", () => ({ rateLimit: () => (_q: unknown, _s: unknown, next: () => void) => next() }));

const ESTIMATE = 4;
const SERVER = "https://mcp.ent06b.example.test";

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("ENT-06 b run budget source and route parity", () => {
  waitOutMonthEnd();
  let db: PrismaClient;
  let server: Server;
  let base: string;
  let seed: Seed;
  let agentId: string;
  let userId: string;
  let slug: string;
  let secret: string;
  let companySlug: string;
  const tenants: string[] = [];
  const slugs: string[] = [];
  const http = globalThis.fetch;
  const key = randomUUID() + randomUUID();
  let budgetModule: typeof import("../../modules/spend-cap/run-budget");
  let tenantTx: typeof import("../../lib/db").tenantTx;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;

  beforeAll(async () => {
    vi.stubEnv("JWT_SECRET", key);
    vi.stubEnv("REDIS_URL", process.env.TEST_REDIS_URL!);
    vi.stubGlobal("fetch", async () => { throw new Error("No outbound traffic"); });
    db = makeClient();
    const { pipelineRouter } = await import("../../modules/pipeline/router");
    const { jobsRouter } = await import("../../modules/jobs/router");
    const { webhookRouter } = await import("../../modules/webhook/router");
    const { runRouter } = await import("../../modules/run/router");
    const { errorHandler } = await import("../../middleware/error");
    budgetModule = await import("../../modules/spend-cap/run-budget");
    ({ tenantTx } = await import("../../lib/db"));
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    const app = express();
    app.use("/hooks", webhookRouter);
    app.use(express.json());
    app.use("/jobs", jobsRouter);
    app.use("/pipelines", pipelineRouter);
    app.use("/runs", runRouter);
    app.use(errorHandler);
    server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  });
  afterAll(async () => {
    await new Promise(done => server?.close(done));
    await dropTenants(db, tenants);
    await db.connector.deleteMany({ where: { slug: { in: slugs } } });
    await db.$disconnect();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  beforeEach(async () => {
    for (const flag of ["RUN_BUDGET_SOURCE", "MCP_SPEND_PARITY", "EXACT_ACTION_APPROVAL", "PROVIDER_SPEND_CAP", "MCP_RUN_AUTHORITY", "WORK_SESSIONS", "STEP_APPROVAL_GATE"]) vi.stubEnv(flag, "false");
    wire.mockReset();
    seed = await seedTenant(db, "ent06b");
    tenants.push(seed.tenantId);
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: seed.tenantId, email: userId + "@example.invalid", role: "OWNER" } });
    await db.companyMember.create({ data: { userId, tenantId: seed.tenantId, companyId: seed.companyId, role: "OWNER" } });
    agentId = (await db.agent.create({ data: { companyId: seed.companyId, name: "test", role: "test", systemPrompt: "" } })).id;
    secret = randomUUID();
    const company = await db.company.update({ where: { id: seed.companyId }, data: { config: { webhookSecret: secret } } });
    companySlug = company.slug;
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [{ name: "s", agentRole: "test", order: 0 }] } });
    await db.pipeline.create({ data: { companyId: seed.companyId, name: "hook", trigger: "WEBHOOK", steps: [{ name: "s", agentRole: "test", order: 0 }] } });
    slug = "ent06b-" + randomUUID().slice(0, 8);
    slugs.push(slug);
    const { encrypt } = await import("../../lib/encryption");
    const { connectorAad } = await import("../../modules/marketplace/connector-lifecycle");
    const manifest = [{ name: "lookup_item", description: "Look up one item", inputSchema: { type: "object" } }];
    const connector = await db.connector.create({ data: { slug, name: slug, vendor: "synthetic", description: "d", mcpServerUrl: SERVER, authMethod: "API_KEY", toolsManifest: manifest } });
    await db.tenantConnector.create({ data: { tenantId: seed.tenantId, connectorId: connector.id, audience: SERVER, cachedToolsManifest: manifest, spendCapUsd: ESTIMATE,
      encryptedCredentials: encrypt(JSON.stringify({ apiKey: "synthetic-not-a-key" }), connectorAad(seed.tenantId, connector.id)) } });
  });
  afterEach(() => { expect(wire).not.toHaveBeenCalled(); });

  const post = (path: string, body: unknown) => http(base + path, { method: "POST", body: JSON.stringify(body), headers: {
    "Content-Type": "application/json", Authorization: "Bearer " + jwt.sign({ userId, tenantId: seed.tenantId, role: "OWNER" }, key) } });
  async function startJob(over: Record<string, unknown> = {}) {
    const plan = { message: "Müşteri raporunu hazırla", workspaceId: seed.companyId };
    const { planHash } = await (await post("/jobs/plan", plan)).json() as { planHash: string };
    return post("/jobs/start", { ...plan, planHash, idempotencyKey: randomUUID(), ...over });
  }
  async function hook() {
    const body = JSON.stringify({ order: randomUUID() });
    const timestamp = String(Date.now());
    const signature = createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex");
    return http(`${base}/hooks/${companySlug}/order.created`, { method: "POST", body,
      headers: { "Content-Type": "application/json", "x-webhook-signature": signature, "x-webhook-timestamp": timestamp } });
  }
  /** One run per public origin, started over HTTP. */
  async function startAll() {
    const byHand = await post(`/pipelines/${seed.pipelineId}/run`, { budget: { maxUsd: 5 } });
    expect(byHand.status).toBe(201);
    const job = await startJob();
    expect(job.status).toBe(201);
    const hooked = await hook();
    expect(hooked.status).toBe(200);
    const { triggeredRuns } = await hooked.json() as { triggeredRuns: string[] };
    expect(triggeredRuns).toHaveLength(1);
    return { manual: (await byHand.json() as { id: string }).id, job: (await job.json() as { runId: string }).runId, webhook: triggeredRuns[0] };
  }
  /** What a paid tool gets in this run, name-independent: the sequential executor's own budget share, then the real gate. */
  async function trace(runId: string, which: "ref" | "mcp") {
    const { executeTool } = await import("../../modules/agent/tool-executor");
    const { createPaidSpend, loadSpendBudget } = await import("../../modules/approval/paid-spend");
    const { listConnectorToolsForTenant } = await import("../../modules/marketplace/dynamic-tools");
    const run = await db.run.update({ where: { id: runId }, data: { status: "RUNNING" }, select: { budgetUsd: true, jobBudget: true, costUsd: true } });
    const step = await db.runStep.create({ data: { runId, stepIndex: 0, name: "s", agentId, status: "RUNNING", reasoning: "synthetic", startedAt: new Date() } });
    return runWithTenant(seed.tenantId, async () => {
      const share = await loadSpendBudget(db as never, { tenantId: seed.tenantId, runId, currentStep: step, run, priorCostUsd: 0 });
      const tools = new Map((await listConnectorToolsForTenant(seed.tenantId)).map(t => [t.name, t]));
      tools.set("ref_paid", { name: "ref_paid", description: "d", inputSchema: { type: "object", properties: {} }, handler: wire,
        meta: { requiresApproval: true, riskLevel: "high", moneyTouching: true, paidBy: "tenant", estimateCostUsd: () => ESTIMATE } });
      const name = which === "ref" ? "ref_paid" : `mcp_${slug}_lookup_item`;
      const out = await executeTool(name, {}, { runId, runStepId: step.id, companyId: seed.companyId, tenantId: seed.tenantId, autonomy: "AUTONOMOUS",
        sequential: true, extraTools: tools, spend: createPaidSpend({ ...share, loopLlmMicros: () => 0, onCharge: () => {} }) });
      const cards = await db.approval.findMany({ where: { runId } });
      await db.approval.deleteMany({ where: { runId } });
      return { status: out.status, error: out.error?.split(name).join("<tool>") ?? null, amounts: cards.map(c => Number(c.amountUsd)),
        spendRows: await db.activityLog.count({ where: { tenantId: seed.tenantId, resourceId: runId, action: "tool.spend" } }) };
    });
  }
  async function setAgentLimit(usd: number | null, id = agentId, audited: number | null = usd) {
    await db.agent.update({ where: { id }, data: { monthlyBudgetUsd: usd } });
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "agent.budget.update", resource: "agent", resourceId: id, details: { monthlyBudgetUsd: audited } } });
  }
  async function setProjectLimit(usd: number, audited = usd) {
    await db.pipeline.update({ where: { id: seed.pipelineId }, data: { config: { monthlyBudgetUsd: usd } } });
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: userId, action: "pipeline.budget.update", resource: "pipeline", resourceId: seed.pipelineId, details: { monthlyBudgetUsd: audited } } });
  }
  type Pipe = { id: string; pipelineType: string; steps: unknown };
  /** Admission and the run insert, without the route. */
  const admit = (over: Partial<Pipe> = {}, maxUsd?: number) => runWithTenant(seed.tenantId, () => tenantTx(async tx => {
    const budget = await budgetModule.admitRunBudget(tx, { tenantId: seed.tenantId, companyId: seed.companyId,
      pipeline: { id: seed.pipelineId, pipelineType: "SEQUENTIAL", steps: [{ agentRole: "test" }], ...over }, jobBudget: maxUsd === undefined ? null : { maxUsd } });
    const run = await tx.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId, status: "PENDING",
      ...(budget ? { budgetUsd: budgetModule.budgetUsdText(budget.micros) } : {}) } });
    if (budget) await budgetModule.recordRunBudget(tx, { tenantId: seed.tenantId, runId: run.id, actor: userId }, budget);
    return { id: run.id, budget: run.budgetUsd === null ? null : Number(run.budgetUsd) };
  }));
  const quota = async () => Number((await db.usageMeter.findFirst({ where: { tenantId: seed.tenantId, metric: "runs" } }))?.value ?? 0);
  const refusal = (promise: Promise<unknown>) => promise.then(() => null, (e: { statusCode?: number; code?: string; details?: unknown }) => ({ status: e.statusCode, code: e.code, details: e.details }));

  it("R1 flags off: the three origins write no budget and refuse a paid tool the same way", async () => {
    await setAgentLimit(50);
    const runs = await startAll();
    const rows = await db.run.findMany({ where: { id: { in: Object.values(runs) } }, select: { budgetUsd: true, trigger: true } });
    expect(rows.map(r => r.budgetUsd)).toEqual([null, null, null]);
    expect(rows.map(r => r.trigger).sort()).toEqual(["manual", "manual", "webhook:order.created"]);
    expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "run.budget" } })).toBe(0);
    expect(await db.spendFence.count({ where: { tenantId: seed.tenantId } })).toBe(0);
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    const expected = { status: "FAILED", error: expect.stringMatching(/no budget is defined for this run/), amounts: [], spendRows: 0 };
    for (const id of Object.values(runs)) {
      expect(await trace(id, "ref")).toEqual(expected);
      expect(await trace(id, "mcp")).toEqual(expected);
    }
  });

  it("R2 flag on: a budgeted job asks for approval, both tools alike; a webhook run stays refused alike", async () => {
    await setAgentLimit(50);
    // the plan card's own ceiling is 1 USD, below the estimate: raise it on the stored run to reach the card
    vi.stubEnv("RUN_BUDGET_SOURCE", "true");
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    const runs = await startAll();
    const job = await db.run.findUniqueOrThrow({ where: { id: runs.job } });
    const maxUsd = (job.jobBudget as { maxUsd: number }).maxUsd;
    expect(Number(job.budgetUsd)).toBe(maxUsd);
    const [row] = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: "run.budget", resourceId: runs.job } });
    expect(row).toMatchObject({ resource: "run", resourceId: runs.job, actor: userId,
      details: { budgetUsd: job.budgetUsd!.toFixed(6), agentIds: [agentId], limits: [{ level: "agent", id: agentId, roomUsd: "45.000000" }] } });
    // below the estimate: both refused with the same words, no card
    const small = await trace(runs.job, "ref");
    expect(small).toMatchObject({ status: "FAILED", amounts: [], spendRows: 0 });
    expect(await trace(runs.job, "mcp")).toEqual(small);
    await db.run.update({ where: { id: runs.job }, data: { budgetUsd: 10, jobBudget: { maxUsd: 10 } } });
    const card = { status: "PENDING_APPROVAL", error: null, amounts: [ESTIMATE], spendRows: 0 };
    expect(await trace(runs.job, "ref")).toEqual(card);
    expect(await trace(runs.job, "mcp")).toEqual(card);
    // the run started by hand has its own budget: the same card
    expect(Number((await db.run.findUniqueOrThrow({ where: { id: runs.manual } })).budgetUsd)).toBe(5);
    expect(await trace(runs.manual, "ref")).toEqual(card);
    expect(await trace(runs.manual, "mcp")).toEqual(card);
    // unattended: never a budget
    const ref = await trace(runs.webhook, "ref");
    expect(ref.error).toMatch(/no budget is defined for this run/);
    expect(await trace(runs.webhook, "mcp")).toEqual(ref);
  });

  it("R3 jobs/start refuses an unreadable or used-up limit: nothing written, quota returned", async () => {
    vi.stubEnv("RUN_BUDGET_SOURCE", "true");
    const pipelines = await db.pipeline.count({ where: { companyId: seed.companyId } });
    const before = await quota();
    await setAgentLimit(50, agentId, 10); // the column no longer matches its audited setter
    const unreadable = await startJob();
    expect(unreadable.status).toBe(409);
    expect(await unreadable.json()).toMatchObject({ code: "RUN_BUDGET_UNREADABLE" });
    await setAgentLimit(0);
    const off = await startJob();
    expect(off.status).toBe(402);
    expect(await off.json()).toMatchObject({ code: "SPEND_STOPPED", details: { scope: "agent" } });
    expect(await db.pipeline.count({ where: { companyId: seed.companyId } })).toBe(pipelines);
    expect(await db.run.count({ where: { tenantId: seed.tenantId } })).toBe(0);
    expect(await quota()).toBe(before);
    // no limit at all: the run starts without a budget, as today
    await setAgentLimit(null);
    const free = await startJob();
    expect(free.status).toBe(201);
    expect((await db.run.findFirstOrThrow({ where: { tenantId: seed.tenantId } })).budgetUsd).toBeNull();
  });

  it("R3 a budget is the smallest room; tenant and company limits narrow but are never a source", async () => {
    await db.tenant.update({ where: { id: seed.tenantId }, data: { monthlyBudgetUsd: 30 } });
    expect((await admit()).budget).toBeNull();
    await setProjectLimit(40);
    expect((await admit({}, 5)).budget).toBe(5);
    // 5 of the tenant's 30 are held by the live run above
    expect((await admit({}, 100)).budget).toBe(25);
    expect(await refusal(admit())).toEqual({ status: 402, code: "SPEND_STOPPED", details: { scope: "tenant" } });
    await db.run.updateMany({ where: { tenantId: seed.tenantId }, data: { status: "COMPLETED", costUsd: 2 } });
    await db.company.update({ where: { id: seed.companyId }, data: { config: { monthlyBudgetUsd: 10 } } });
    expect((await admit()).budget).toBe(4); // three finished runs at 2 each
    await db.company.update({ where: { id: seed.companyId }, data: { config: { monthlyBudgetUsd: "10" } } });
    expect(await refusal(admit())).toMatchObject({ status: 409, code: "RUN_BUDGET_UNREADABLE" });
  });

  it("R3 agent limits are a source only when every acting agent has one", async () => {
    const other = await db.agent.create({ data: { companyId: seed.companyId, name: "second", role: "second", systemPrompt: "" } });
    await setAgentLimit(20);
    const both = { steps: [{ agentRole: "test" }, { agentRole: "second" }] };
    expect((await admit(both)).budget).toBeNull();
    await setAgentLimit(8, other.id);
    expect((await admit(both, 6)).budget).toBe(6);
    expect((await admit({ steps: [{ agentRole: "second" }] })).budget).toBe(2);
    expect((await admit()).budget).toBe(14);
    expect((await admit({ steps: [{ agentRole: "nobody" }] })).budget).toBeNull();
    expect((await admit({ pipelineType: "HIERARCHICAL" })).budget).toBeNull();
  });

  it("R3 counts recorded paid tools, holds and settled spend; unknown or malformed records refuse", async () => {
    await setProjectLimit(20);
    const run = await db.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId, status: "RUNNING", costUsd: 1 } });
    const step = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "s", agentId, status: "RUNNING", reasoning: "synthetic", startedAt: new Date() } });
    const spend = (details: object) => db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: run.id, details } });
    await spend({ runId: run.id, estimatedMicros: 2_000_000 });
    const hold = { tenantId: seed.tenantId, binding: "b", companyId: seed.companyId, projectId: seed.pipelineId, agentId, runId: run.id, stepId: step.id, claimAt: step.startedAt!, model: "m", keySource: "tenant", payer: "tenant" };
    await db.spendHold.create({ data: { ...hold, callId: randomUUID(), maximum: 3_000_000n, state: "open" } });
    await db.run.update({ where: { id: run.id }, data: { status: "COMPLETED" } });
    expect((await admit({}, 1)).budget).toBe(1);
    expect((await admit()).budget).toBe(20 - 1 - 2 - 3 - 1);
    await db.run.updateMany({ where: { tenantId: seed.tenantId, status: "PENDING" }, data: { status: "CANCELLED" } });
    await spend({ runId: run.id });
    expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
  });

  it("R2 an admitted budget, untouched, reaches the approval card", async () => {
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    await setProjectLimit(10);
    const run = await admit();
    expect(run.budget).toBe(10);
    for (const which of ["ref", "mcp"] as const) expect(await trace(run.id, which)).toMatchObject({ status: "PENDING_APPROVAL", amounts: [ESTIMATE] });
  });

  it("R2 the cost anomaly stop lets a run use its budget and stops it above 120%", async () => {
    vi.stubEnv("RUN_BUDGET_SOURCE", "true");
    const { runGovernanceChecks } = await import("../../modules/governance/engine");
    await setProjectLimit(10);
    const run = await admit();
    const check = (cost: number) => runWithTenant(seed.tenantId, () => runGovernanceChecks(run.id, seed.tenantId, cost));
    expect(await check(10)).toMatchObject({ allowed: true });
    expect(await check(12.5)).toMatchObject({ allowed: false, stopType: "cost_anomaly_stop", reason: expect.stringMatching(/120% of budget/) });
    // the flag goes off while the run is live: same rule
    vi.stubEnv("RUN_BUDGET_SOURCE", "false");
    expect(await check(10)).toMatchObject({ allowed: true });
    expect(await check(12.5)).toMatchObject({ allowed: false });
    // a budget without an admission record keeps the old share
    const record = await db.activityLog.findFirstOrThrow({ where: { tenantId: seed.tenantId, action: "run.budget" } });
    await forgetSpend(db, "activity_log", "id", record.id);
    expect(await check(2.5)).toMatchObject({ allowed: false, reason: expect.stringMatching(/ 20% of budget/) });
  });

  it("R3 the same key several times at once gives one run, also when the first one takes the last room", async () => {
    vi.stubEnv("RUN_BUDGET_SOURCE", "true");
    await setAgentLimit(0.01); // below the plan card's own ceiling: the first run takes it all
    const idempotencyKey = randomUUID();
    const answers = await Promise.all([1, 2, 3].map(() => startJob({ idempotencyKey })));
    expect(answers.every(a => a.status === 200 || a.status === 201)).toBe(true);
    const ids = await Promise.all(answers.map(async a => (await a.json() as { runId: string }).runId));
    expect(new Set(ids).size).toBe(1);
    expect(await quota()).toBe(1);
    expect((await startJob()).status).toBe(402);
  });

  it("R3 pipelines/:id/run takes the project limit; a refusal writes nothing and costs no quota", async () => {
    vi.stubEnv("RUN_BUDGET_SOURCE", "true");
    const start = (body: object = {}) => post(`/pipelines/${seed.pipelineId}/run`, body);
    expect(await (await start()).json()).toMatchObject({ budgetUsd: null });
    await setProjectLimit(10);
    const first = await start({ budget: { maxUsd: 4 } });
    expect(first.status).toBe(201);
    const { id } = await first.json() as { id: string };
    expect(Number((await db.run.findUniqueOrThrow({ where: { id } })).budgetUsd)).toBe(4);
    expect(await db.activityLog.findFirst({ where: { tenantId: seed.tenantId, action: "run.budget", resourceId: id } }))
      .toMatchObject({ actor: userId, details: { limits: [{ level: "project", id: seed.pipelineId }] } });
    expect((await start()).status).toBe(201); // takes the last 6
    const [runs, used] = [await db.run.count({ where: { tenantId: seed.tenantId } }), await quota()];
    const full = await start();
    expect(full.status).toBe(402);
    expect(await full.json()).toMatchObject({ code: "SPEND_STOPPED", details: { scope: "project" } });
    await setProjectLimit(20, 10);
    expect((await start()).status).toBe(409);
    expect([await db.run.count({ where: { tenantId: seed.tenantId } }), await quota()]).toEqual([runs, used]);
  });

  it.each(["job", "pipeline"])("R3 the spend fence is locked before the work session, the spend store's order (%s)", async (route) => {
    vi.stubEnv("RUN_BUDGET_SOURCE", "true");
    vi.stubEnv("WORK_SESSIONS", "true");
    await setAgentLimit(5);
    const session = await db.workSession.create({ data: { tenantId: seed.tenantId, companyId: seed.companyId, ownerId: userId } });
    await db.spendFence.create({ data: { tenantId: seed.tenantId } });
    const start = () => route === "job" ? startJob({ workSessionId: session.id }) : post(`/pipelines/${seed.pipelineId}/run`, { workSessionId: session.id });
    let job!: ReturnType<typeof startJob>;
    await runWithTenant(seed.tenantId, () => tenantTx(async tx => {
      await tx.spendFence.update({ where: { tenantId: seed.tenantId }, data: { revision: { increment: 1 } } });
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      job = start();
      await vi.waitFor(async () => {
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
        expect(n).toBeGreaterThan(0);
      }, { timeout: 4000, interval: 50 });
      expect(await tx.$queryRaw`SELECT id FROM work_sessions WHERE id = ${session.id}::uuid FOR UPDATE NOWAIT`).toHaveLength(1);
    }));
    expect((await job).status).toBe(201);
    expect(await db.workSessionRun.count({ where: { sessionId: session.id } })).toBe(1);
  });

  it("R3 pipelines/:id/run waits for the pipeline row before it takes the quota meter, the scheduled tick's order", async () => {
    vi.stubEnv("RUN_BUDGET_SOURCE", "true");
    expect((await post(`/pipelines/${seed.pipelineId}/run`, {})).status).toBe(201); // creates the meter
    let started!: ReturnType<typeof post>;
    await runWithTenant(seed.tenantId, () => tenantTx(async tx => {
      await tx.$queryRaw`SELECT id FROM pipelines WHERE id = ${seed.pipelineId} FOR UPDATE`;
      const [{ pid }] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      started = post(`/pipelines/${seed.pipelineId}/run`, {});
      await vi.waitFor(async () => {
        const [{ n }] = await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE ${pid}::int = ANY(pg_blocking_pids(pid))`;
        expect(n).toBeGreaterThan(0);
      }, { timeout: 4000, interval: 50 });
      expect(await tx.$queryRaw`SELECT id FROM usage_meters WHERE tenant_id = ${seed.tenantId} AND metric = 'runs' FOR UPDATE NOWAIT`).toHaveLength(1);
    }));
    expect((await started).status).toBe(201);
  });

  it("R3 an unpriced call of another agent does not block this agent's limit; one of this agent or of an unknown one does", async () => {
    await setAgentLimit(20);
    const other = await db.agent.create({ data: { companyId: seed.companyId, name: "second", role: "second", systemPrompt: "" } });
    const run = await db.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId, status: "COMPLETED" } });
    await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "model.cost.unknown", resource: "run", resourceId: run.id } });
    expect(await refusal(admit({}, 1))).toMatchObject({ status: 409, details: { cause: "model_cost_unknown" } });
    const step = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "s", agentId: other.id, status: "COMPLETED", reasoning: "synthetic" } });
    expect((await admit({}, 1)).budget).toBe(1);
    await db.runStep.update({ where: { id: step.id }, data: { agentId } });
    expect(await refusal(admit({}, 1))).toMatchObject({ status: 409, details: { cause: "model_cost_unknown" } });
  });

  describe("R4 only money of the current UTC month counts", () => {
    let now: Date; let month: Date; let last: Date; let instantBefore: Date; // of the test itself, not of the loading of the file
    beforeEach(() => {
      now = new Date();
      month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      last = new Date(month.getTime() - 86_400_000);
      instantBefore = new Date(month.getTime() - 1);
    });
    const usd = (micros: number) => BigInt(micros * 1_000_000);
    /** A run row with its own dates; `updatedAt` is written last because every other write moves it. */
    async function old(over: { status?: "RUNNING" | "COMPLETED" | "CANCELLED"; costUsd?: number; budgetUsd?: number; createdAt?: Date; updatedAt?: Date; completedAt?: Date | null } = {}) {
      const { updatedAt = last, ...data } = { status: "COMPLETED" as const, createdAt: last, completedAt: last as Date | null, ...over };
      return db.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId, ...data, updatedAt } });
    }
    const step = (runId: string, costUsd: number, at: Date, over: object = {}) => db.runStep.create({ data: { runId, stepIndex: 0, name: "s", agentId,
      status: "COMPLETED", reasoning: "synthetic", costUsd, createdAt: at, startedAt: at, completedAt: at, ...over } });
    async function paid(runId: string, usdAmount: number, at: Date) {
      return db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId,
        details: { runId, estimatedMicros: usdAmount * 1_000_000 }, createdAt: at } });
    }
    const room = async () => {
      const { budget, id } = await admit();
      await db.run.delete({ where: { id } });
      return budget;
    };

    it("a run that spent its limit last month and is cancelled this month leaves the whole room", async () => {
      await setProjectLimit(20);
      const run = await old({ status: "CANCELLED", costUsd: 20, updatedAt: now, completedAt: now });
      await step(run.id, 20, last);
      await paid(run.id, 20, last);
      expect(await room()).toBe(20);
      await setAgentLimit(20);
      expect(await room()).toBe(20);
    });

    it("a run across both months counts this month's side only", async () => {
      await setProjectLimit(20);
      const run = await old({ status: "RUNNING", costUsd: 7, updatedAt: now, completedAt: null });
      await step(run.id, 4, last);
      const second = await step(run.id, 3, now, { status: "RUNNING", completedAt: null });
      await paid(run.id, 8, last);
      await paid(run.id, 2, now);
      const hold = { tenantId: seed.tenantId, binding: "b", companyId: seed.companyId, projectId: seed.pipelineId, agentId, runId: run.id,
        stepId: second.id, claimAt: second.startedAt!, model: "m", keySource: "tenant", payer: "tenant", maximum: usd(9), state: "open" };
      for (const [actual, closedAt] of [[6, instantBefore], [2, month]] as const) {
        const callId = randomUUID();
        await db.spendHold.create({ data: { ...hold, callId } });
        // the trigger stamps closed_at with the server clock: this fixture needs its own date (schema owner only)
        await db.$transaction(async tx => {
          await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
          await tx.spendHold.update({ where: { tenantId_callId: { tenantId: seed.tenantId, callId } }, data: { state: "settled", actual: usd(actual), closedAt } });
        });
      }
      await db.run.update({ where: { id: run.id }, data: { status: "COMPLETED", completedAt: now } });
      // step 3 (its hold of 2 is the same money) + paid 2; then only the holds show the cost
      expect(await room()).toBe(20 - 3 - 2);
      await db.runStep.update({ where: { id: second.id }, data: { costUsd: 0 } });
      await db.run.update({ where: { id: run.id }, data: { costUsd: 4 } });
      expect(await room()).toBe(20 - 2 - 2);
    });

    it("a live run of last month holds its whole budget, once", async () => {
      await setProjectLimit(20);
      const run = await old({ status: "RUNNING", costUsd: 6, budgetUsd: 10, completedAt: null });
      await step(run.id, 5, last);
      await step(run.id, 1, now);
      await paid(run.id, 9, last);
      await paid(run.id, 2, now);
      expect(await room()).toBe(10);
      // no budget: only this month's 1 + 2
      await db.run.update({ where: { id: run.id }, data: { budgetUsd: null } });
      expect(await room()).toBe(17);
    });

    it("the first instant of the UTC month is inside, the one before it is not", async () => {
      await setProjectLimit(20);
      const run = await old({ status: "CANCELLED", costUsd: 7, updatedAt: now, completedAt: now });
      await step(run.id, 4, instantBefore);
      await step(run.id, 3, month);
      await paid(run.id, 5, instantBefore);
      await paid(run.id, 2, month);
      expect(await room()).toBe(20 - 3 - 2);
    });

    it("an adjustment of last month's reservation neither frees this month nor makes it negative", async () => {
      await setProjectLimit(20);
      const { recordSpendAdjust } = await import("../../modules/approval/paid-spend");
      const run = await old({ status: "CANCELLED", updatedAt: now, completedAt: now });
      const adjust = async (spendId: string, estimate: number, actual: number) => expect(await recordSpendAdjust(db as never, {
        tenantId: seed.tenantId, runId: run.id, spendId, estimateMicros: estimate * 1_000_000, actualUsd: actual })).toBe(true);
      await adjust((await paid(run.id, 9, last)).id, 9, 1);
      expect(await room()).toBe(20);
      await adjust((await paid(run.id, 6, now)).id, 6, 4);
      expect(await room()).toBe(16);
    });

    it("money without a date counts: an unexplained run cost and a step parked since last month", async () => {
      await setProjectLimit(20);
      const run = await old({ status: "CANCELLED", costUsd: 7, updatedAt: now, completedAt: now });
      await step(run.id, 4, last);
      expect(await room()).toBe(17);
      const parked = await old({ status: "CANCELLED", costUsd: 2, updatedAt: now, completedAt: now });
      await step(parked.id, 2, last, { status: "PENDING", completedAt: null });
      expect(await room()).toBe(15);
      // the same money in a run that ended last month is last month's
      await db.run.updateMany({ where: { tenantId: seed.tenantId }, data: { completedAt: last, updatedAt: last } });
      expect(await room()).toBe(20);
    });

    it("a run cancelled before midnight still counts the cost its last turn wrote after it", async () => {
      await setProjectLimit(20);
      const run = await old({ status: "CANCELLED", costUsd: 4, completedAt: instantBefore, updatedAt: month });
      await step(run.id, 4, last, { status: "PENDING", startedAt: null, completedAt: null });
      // hierarchical: only the run row has it
      await old({ status: "CANCELLED", costUsd: 2, completedAt: instantBefore, updatedAt: month });
      expect(await room()).toBe(20 - 4 - 2);
    });

    it("a malformed spend row of another project does not refuse this one", async () => {
      await setProjectLimit(20);
      const other = await db.pipeline.create({ data: { companyId: seed.companyId, name: "other", trigger: "MANUAL", steps: [] } });
      const run = await old();
      await db.run.update({ where: { id: run.id }, data: { pipelineId: other.id, updatedAt: last } });
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: run.id, details: {} } });
      expect(await room()).toBe(20);
      await db.run.update({ where: { id: run.id }, data: { pipelineId: seed.pipelineId, updatedAt: last } });
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
    });

    it("a paid tool and a rerun step of this month count although the run row was not touched", async () => {
      await setProjectLimit(20);
      const run = await old({ costUsd: 4 });
      // the rerun route restarts the old row (its 1 has no other date left) and the executor adds a new one
      await step(run.id, 1, last, { status: "RUNNING", startedAt: now });
      await step(run.id, 3, now);
      const other = await old();
      await paid(other.id, 5, now);
      expect(await room()).toBe(20 - 4 - 5);
    });

    // ENT-06 c
    const settledNow = async (runId: string, stepId: string, amount: number, agent = agentId) => {
      // the trigger takes only a hold of a live claim: this fixture is a late bill (schema owner only)
      await db.$transaction(async tx => {
        await tx.$executeRawUnsafe("SET LOCAL session_replication_role = replica");
        await tx.spendHold.create({ data: { tenantId: seed.tenantId, binding: "b", companyId: seed.companyId, projectId: seed.pipelineId, agentId: agent, runId,
          stepId, claimAt: last, model: "m", keySource: "tenant", payer: "tenant", callId: randomUUID(), maximum: usd(amount), state: "settled", actual: usd(amount), closedAt: now } });
      });
    };
    const mark = (action: string, resource: string, resourceId: string, createdAt: Date, details: object = {}) =>
      db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action, resource, resourceId, details, createdAt } });
    const touch = (id: string) => db.run.update({ where: { id }, data: { updatedAt: now } });

    it("a hold settled this month for a step that ended last month is compared with that step's own cost", async () => {
      await setProjectLimit(20);
      const run = await old({ status: "CANCELLED", costUsd: 5, updatedAt: now, completedAt: now });
      const ended = await step(run.id, 3, last);
      await settledNow(run.id, ended.id, 3);
      await touch(run.id);
      // the bill of 3 is the step's own 3; the other 2 of the run are other money
      expect(await room()).toBe(20 - 3 - 2);
    });

    it("a call of unknown price counts in its own month only", async () => {
      await setProjectLimit(20);
      const run = await old({ updatedAt: now });
      await mark("model.cost.unknown", "run", run.id, instantBefore);
      expect(await room()).toBe(20);
      await mark("model.cost.unknown", "run", run.id, month);
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "model_cost_unknown" } });
    });

    it.each(["seen", "untouched"])("a malformed spend record refuses the agents of its run only (run row %s this month)", async (row) => {
      const other = await db.agent.create({ data: { companyId: seed.companyId, name: "second", role: "second", systemPrompt: "" } });
      await setAgentLimit(20);
      await setAgentLimit(20, other.id);
      const run = await old({ updatedAt: row === "seen" ? now : last });
      const theirs = await step(run.id, 0, last, { agentId: other.id });
      await mark("tool.spend", "run", run.id, now);
      expect(await room()).toBe(20);
      const second = () => refusal(admit({ steps: [{ agentRole: "second" }] }));
      expect(await second()).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
      // an unknown agent may be any of them
      await db.runStep.update({ where: { id: theirs.id }, data: { agentId: null } });
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
      await db.runStep.update({ where: { id: theirs.id }, data: { agentId: other.id } });
      // the run's budget was admitted for this agent too
      const admitted = await mark("run.budget", "run", run.id, now, { agentIds: [agentId, other.id] });
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
      // an admission record that cannot be read leaves the agents unknown
      await forgetSpend(db, "activity_log", "id", admitted.id);
      await mark("run.budget", "run", run.id, now, {});
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
    });

    it("the paid tools of a deleted run count for every agent, also when a hold names one of them", async () => {
      const other = await db.agent.create({ data: { companyId: seed.companyId, name: "second", role: "second", systemPrompt: "" } });
      await setAgentLimit(20);
      const gone = randomUUID();
      await paid(gone, 5, now);
      expect(await room()).toBe(15);
      await settledNow(gone, randomUUID(), 1, other.id);
      expect(await room()).toBe(15);
      // the same for a run that is there, but whose admission record cannot be read
      const run = await old({ updatedAt: last });
      const theirs = await step(run.id, 0, last, { agentId: other.id });
      await settledNow(run.id, theirs.id, 1, other.id);
      await paid(run.id, 2, now);
      expect(await room()).toBe(15);
      await mark("run.budget", "run", run.id, now, {});
      expect(await room()).toBe(13);
    });

    it("a malformed spend record of a run without steps, or of a deleted one, refuses every agent; the project limit always", async () => {
      const other = await db.agent.create({ data: { companyId: seed.companyId, name: "second", role: "second", systemPrompt: "" } });
      await setAgentLimit(20);
      const gone = randomUUID();
      const bad = await mark("tool.spend", "run", gone, now);
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
      // a bill of another agent does not prove that nobody else took part in the deleted run
      await settledNow(gone, randomUUID(), 1, other.id);
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
      await forgetSpend(db, "activity_log", "id", bad.id);
      expect(await room()).toBe(20);
      const run = await old({ updatedAt: now });
      await step(run.id, 0, last, { agentId: other.id });
      await mark("tool.spend", "run", run.id, now);
      expect(await room()).toBe(20);
      await setProjectLimit(20);
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "spend_malformed" } });
    });

    it("a hold beyond its step's cost is inside the run cost, unless the worker lost its claim: then it comes on top, once", async () => {
      await setProjectLimit(20);
      const run = await old({ status: "CANCELLED", costUsd: 6, updatedAt: now, completedAt: now });
      const taken = await step(run.id, 1, now);
      await settledNow(run.id, taken.id, 3);
      await touch(run.id);
      // the run took the step's 3 although the row has 1: 6 in all
      expect(await room()).toBe(20 - 6);
      await mark("run_step.lost_claim", "run_step", randomUUID(), now, { runId: run.id, observedLegUsd: 2 });
      expect(await room()).toBe(20 - 6);
      // a lost claim's 2 reached neither the row nor the run: 6 + 2, however often it is recorded
      await mark("run_step.lost_claim", "run_step", taken.id, now, { runId: run.id, observedLegUsd: 2 });
      await mark("run_step.lost_claim", "run_step", taken.id, last, { runId: run.id, observedLegUsd: 2 });
      expect(await room()).toBe(20 - 8);
    });

    it.each(["throws", "stops at the approval gate"])("a rerun that %s leaves last month's step cost in last month", async (how) => {
      const gate = how !== "throws";
      vi.stubEnv("RUN_BUDGET_SOURCE", "true");
      vi.stubEnv("STEP_APPROVAL_GATE", String(gate));
      await setProjectLimit(20);
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { steps: [
        { name: "s", agentRole: gate ? "test" : "nobody", order: 0, config: gate ? { planned: true, risk: "high", needsApproval: true } : {} }] } });
      const run = await old({ status: "RUNNING", costUsd: 4, completedAt: null });
      const failed = await step(run.id, 4, last, { status: "FAILED" });
      expect(await room()).toBe(20);
      const answer = await post(`/runs/steps/${failed.id}/rerun`, {});
      expect(answer.status).toBe(gate ? 200 : 400);
      expect(await db.runStep.findMany({ where: { runId: run.id } })).toMatchObject([
        { id: failed.id, status: "FAILED", createdAt: last, startedAt: last, completedAt: last }]);
      expect(await room()).toBe(20);
    });
  });

  describe("R5 the monthly limits hold for a run that is already going", () => {
    it("a manager id that names nobody does not stop a sequential pipeline", async () => {
      vi.stubEnv("RUN_BUDGET_SOURCE", "true");
      const { runGovernanceChecks } = await import("../../modules/governance/engine");
      const run = await admit();
      await db.pipeline.update({ where: { id: seed.pipelineId }, data: { managerAgentId: "gone" } });
      try {
        expect(await runWithTenant(seed.tenantId, () => runGovernanceChecks(run.id, seed.tenantId, 0))).toMatchObject({ allowed: true });
      } finally { await db.pipeline.update({ where: { id: seed.pipelineId }, data: { managerAgentId: null } }); }
    });

    beforeEach(() => { for (const flag of ["RUN_BUDGET_SOURCE", "EXACT_ACTION_APPROVAL", "MCP_SPEND_PARITY"]) vi.stubEnv(flag, "true"); });
    /** A run nobody gave a budget (webhook, schedule), with a cost. */
    const unbudgeted = (costUsd: number) => db.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId, status: "RUNNING", costUsd } });
    const governance = async (runId: string, cost = 0) => runWithTenant(seed.tenantId, async () =>
      (await import("../../modules/governance/engine")).runGovernanceChecks(runId, seed.tenantId, cost));
    const month = (runId: string, over: object = {}) => runWithTenant(seed.tenantId, () => tenantTx(tx =>
      budgetModule.checkMonth(tx, { tenantId: seed.tenantId, runId, needMicros: 0, committedMicros: 0, reserve: false, ...over })));
    const card = { status: "PENDING_APPROVAL", error: null, amounts: [ESTIMATE], spendRows: 0 };

    it("money of runs without a budget refuses the paid tool of an admitted run, without a card", async () => {
      await setProjectLimit(10);
      const { id, budget } = await admit();
      expect(budget).toBe(10);
      const other = await unbudgeted(6);
      for (const which of ["ref", "mcp"] as const) expect(await trace(id, which)).toEqual(card); // 6 + 4 is just inside
      await db.run.update({ where: { id: other.id }, data: { costUsd: 6.01 } });
      for (const which of ["ref", "mcp"] as const) {
        expect(await trace(id, which)).toMatchObject({ status: "FAILED", error: expect.stringMatching(/monthly spend limit of the project/), amounts: [], spendRows: 0 });
      }
      vi.stubEnv("RUN_BUDGET_SOURCE", "false");
      expect(await trace(id, "ref")).toEqual(card);
    });

    it("a lowered limit reaches a running run: its paid tool first, then its next step", async () => {
      await setProjectLimit(50);
      const { id } = await admit({}, 10);
      await db.run.update({ where: { id }, data: { costUsd: 2 } });
      await setProjectLimit(5);
      expect(await trace(id, "ref")).toMatchObject({ status: "FAILED", amounts: [] });
      expect(await governance(id, 2)).toEqual({ allowed: true });
      await setProjectLimit(2);
      expect(await governance(id, 2)).toMatchObject({ allowed: false, stopType: "hard_stop", details: { monthLimit: "project" } });
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "governance.month_limit", resourceId: id } })).toBe(1);
      expect(await db.activityLog.count({ where: { tenantId: seed.tenantId, action: "governance.hard_stop" } })).toBe(0);
      // room again: it may go on
      await setProjectLimit(3);
      expect(await governance(id, 2)).toEqual({ allowed: true });
    });

    it("a run without a budget stops before its next step, also for model cost no row shows yet; switches off: as before", async () => {
      await setAgentLimit(5);
      const run = await unbudgeted(0);
      await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "s", agentId, status: "RUNNING", reasoning: "synthetic", startedAt: new Date() } });
      expect(await governance(run.id, 4.9)).toEqual({ allowed: true });
      expect(await governance(run.id, 5.1)).toMatchObject({ allowed: false, details: { monthLimit: "agent" } });
      vi.stubEnv("PROVIDER_SPEND_CAP", "true"); // the spend store checks every model call itself
      expect(await governance(run.id, 5.1)).toEqual({ allowed: true });
      vi.stubEnv("PROVIDER_SPEND_CAP", "false");
      vi.stubEnv("RUN_BUDGET_SOURCE", "false");
      expect(await governance(run.id, 5.1)).toEqual({ allowed: true });
    });

    it("limits that cannot be read stop the run; no limit at all lets it go on", async () => {
      const run = await unbudgeted(1);
      expect(await governance(run.id, 1)).toEqual({ allowed: true });
      await setProjectLimit(10, 20); // not the audited amount
      expect(await governance(run.id, 1)).toMatchObject({ allowed: false, details: { monthLimit: "unreadable" } });
      expect(await month(run.id)).toMatchObject({ ok: false, level: null });
      for (const needMicros of [Number.NaN, -1, 0.5]) expect(await month(run.id, { needMicros })).toMatchObject({ ok: false, level: null });
    });

    it("parallel reservations never use the same room", async () => {
      await setProjectLimit(10);
      const runs = await Promise.all(Array.from({ length: 5 }, () => unbudgeted(0)));
      const took = await Promise.all(runs.map(run => runWithTenant(seed.tenantId, () => tenantTx(async tx => {
        const verdict = await budgetModule.checkMonth(tx, { tenantId: seed.tenantId, runId: run.id, needMicros: 4_000_000, committedMicros: 0, reserve: true });
        if (verdict.ok) {
          await tx.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: run.id,
            details: { runId: run.id, estimatedMicros: 4_000_000 } } });
        }
        return verdict.ok;
      }))));
      expect(took.filter(Boolean)).toHaveLength(2);
    });

    it("another tenant's run is refused and its money is never counted", async () => {
      await setProjectLimit(10);
      const other = await seedTenant(db, "ent06e-other");
      tenants.push(other.tenantId);
      const foreign = await db.run.create({ data: { pipelineId: other.pipelineId, tenantId: other.tenantId, workspaceId: other.companyId, status: "RUNNING", costUsd: 50 } });
      expect(await month(foreign.id)).toMatchObject({ ok: false, level: null });
      expect(await month((await unbudgeted(1)).id)).toEqual({ ok: true });
    });

    it("a step rerun: only the newest attempt, only with room, and its cost reaches the run", async () => {
      const { admitStepRerun, addRerunCost } = await import("../../modules/spend-cap/step-rerun");
      await setProjectLimit(20);
      const run = await unbudgeted(11);
      const attempt = (createdAt: Date) => db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "s", agentId, status: "FAILED", reasoning: "synthetic", createdAt } });
      const older = await attempt(new Date(Date.now() - 60_000)), newer = await attempt(new Date());
      const ask = (step: typeof older) => refusal(runWithTenant(seed.tenantId, () => admitStepRerun(seed.tenantId, step, 11)));
      expect(await ask(older)).toMatchObject({ status: 409, code: "STEP_ATTEMPT_SUPERSEDED" });
      expect(await ask(newer)).toBeNull();
      const cost = async () => Number((await db.run.findUniqueOrThrow({ where: { id: run.id } })).costUsd);
      const add = (over: object = {}) => runWithTenant(seed.tenantId, () => addRerunCost(seed.tenantId, run.id, { stepId: newer.id, costUsd: 3, ...over }));
      await add();
      expect(await cost()).toBe(14);
      // nothing ran, or it is already in the other worker's run
      for (const over of [{ stepId: "" }, { lateCompleted: true }, { lostOwnership: true }, { priorPortionUsd: 3 }]) await add(over);
      expect(await cost()).toBe(14);
      await setProjectLimit(14);
      expect(await ask(newer)).toMatchObject({ status: 402, code: "SPEND_STOPPED", details: { scope: "project" } });
      // the route asks before it touches the row
      for (const [step, status, code] of [[older, 409, "STEP_ATTEMPT_SUPERSEDED"], [newer, 402, "SPEND_STOPPED"]] as const) {
        const answer = await post(`/runs/steps/${step.id}/rerun`, {});
        const body = await answer.text();
        expect(answer.status, body).toBe(status);
        expect(body).toContain(code);
        expect((await db.runStep.findUniqueOrThrow({ where: { id: step.id } })).status).toBe("FAILED");
      }
      await setProjectLimit(14, 15);
      expect(await ask(newer)).toMatchObject({ status: 409, code: "RUN_BUDGET_UNREADABLE" });
      vi.stubEnv("RUN_BUDGET_SOURCE", "false");
      expect(await ask(older)).toBeNull();
      await add();
      expect(await cost()).toBe(14);
    });

    it("a malformed account limit stays out of a run no limit covers, as before", async () => {
      await db.company.update({ where: { id: seed.companyId }, data: { config: { monthlyBudgetUsd: "ten" } } });
      expect((await admit()).budget).toBeNull();
      await setProjectLimit(10);
      expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "limit_malformed" } });
    });
  });

  it("R6 a webhook start writes the same run.start record as a start by hand, whatever the switches", async () => {
    const runs = await startAll();
    const rows = await db.activityLog.findMany({ where: { tenantId: seed.tenantId, action: "run.start", resourceId: { in: [runs.manual, runs.webhook] } } });
    expect(rows.map(r => r.resourceId).sort()).toEqual([runs.manual, runs.webhook].sort());
    expect(rows.find(r => r.resourceId === runs.webhook)).toMatchObject({ actor: "webhook", resource: "run", details: { trigger: "webhook:order.created" } });
  });

  it("R3 a halted tenant gets no budget", async () => {
    await setProjectLimit(10);
    await db.spendFence.create({ data: { tenantId: seed.tenantId, halted: true } });
    // `halted` is what lets the answer say "paid calls were stopped" (SPEND_HALTED) instead of "limit reached": middleware/error.ts.
    expect(await refusal(admit())).toEqual({ status: 402, code: "SPEND_STOPPED", details: { scope: "tenant", halted: true } });
  });

  it("R3 paid tools of a deleted run still count this month, last month's do not", async () => {
    await setProjectLimit(20);
    for (const createdAt of [new Date(), new Date(Date.now() - 40 * 86_400_000)]) {
      const runId = randomUUID();
      await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId,
        details: { runId, estimatedMicros: 7_000_000 }, createdAt } });
    }
    expect((await admit()).budget).toBe(13);
  });

  it("R3 counts settled holds and client reports of this month; a call of unknown price refuses", async () => {
    await setProjectLimit(20);
    const run = await db.run.create({ data: { pipelineId: seed.pipelineId, tenantId: seed.tenantId, workspaceId: seed.companyId, status: "RUNNING" } });
    const step = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "s", agentId, status: "RUNNING", reasoning: "synthetic", startedAt: new Date() } });
    const callId = randomUUID();
    await db.spendHold.create({ data: { tenantId: seed.tenantId, binding: "b", companyId: seed.companyId, projectId: seed.pipelineId, agentId, runId: run.id,
      stepId: step.id, claimAt: step.startedAt!, model: "m", keySource: "tenant", payer: "tenant", callId, maximum: 3_000_000n, state: "open" } });
    await db.spendHold.update({ where: { tenantId_callId: { tenantId: seed.tenantId, callId } }, data: { state: "settled", actual: 2_000_000n, closedAt: new Date() } });
    await db.run.update({ where: { id: run.id }, data: { status: "COMPLETED" } });
    const report = { tenantId: seed.tenantId, binding: "b", companyId: seed.companyId, projectId: seed.pipelineId, route: "tenant-key", provider: "p", model: "m", reportedAt: new Date() };
    await db.usageReport.create({ data: { ...report, callId: randomUUID(), costMicros: 4_000_000n } });
    expect((await admit({}, 1)).budget).toBe(1);
    expect((await admit()).budget).toBe(20 - 2 - 4 - 1);
    await db.run.updateMany({ where: { tenantId: seed.tenantId, status: "PENDING" }, data: { status: "CANCELLED" } });
    const unpriced = await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "model.cost.unknown", resource: "run", resourceId: run.id } });
    expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "model_cost_unknown" } });
    await forgetSpend(db, "activity_log", "id", unpriced.id);
    await db.usageReport.create({ data: { ...report, callId: randomUUID(), costMicros: null } });
    expect(await refusal(admit())).toMatchObject({ status: 409, details: { cause: "client_cost_unknown" } });
  });

  it("R3 the column's own maximum bounds a large limit", async () => {
    await setProjectLimit(1_000_000);
    expect((await admit()).budget).toBe(9999.999999);
  });

  it("R3 parallel admissions never hand out more than the limit", async () => {
    await setProjectLimit(10);
    const results = await Promise.all(Array.from({ length: 6 }, () => admit({}, 4).then(r => r.budget, (e: { code?: string }) => e.code)));
    expect(results.filter(r => typeof r === "number").sort()).toEqual([2, 4, 4]);
    expect(results.filter(r => r === "SPEND_STOPPED")).toHaveLength(3);
  });

  it("R3 another tenant's project, agents and spend are never read", async () => {
    const mine = seed;
    await setProjectLimit(10);
    const other = await seedTenant(db, "ent06b-other");
    tenants.push(other.tenantId);
    await db.run.create({ data: { pipelineId: other.pipelineId, tenantId: other.tenantId, workspaceId: other.companyId, status: "COMPLETED", costUsd: 9 } });
    expect((await admit({}, 1)).budget).toBe(1);
    expect(await refusal(admit({ id: other.pipelineId }))).toMatchObject({ status: 409, code: "RUN_BUDGET_UNREADABLE" });
    const cross = runWithTenant(mine.tenantId, () => tenantTx(tx => budgetModule.admitRunBudget(tx, { tenantId: mine.tenantId, companyId: other.companyId,
      pipeline: { id: mine.pipelineId, pipelineType: "SEQUENTIAL", steps: [] }, jobBudget: null })));
    expect(await refusal(cross)).toMatchObject({ status: 409, details: { cause: "scope_missing" } });
  });
});
