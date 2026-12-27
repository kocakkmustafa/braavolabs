/**
 * ENT-06 (BRA-489): work that comes in from outside (public API / webhook runs, MCP connector tools) cannot skip the budget or
 * the approval. Real Postgres, the REAL executeTool and approved-call replay, a fake MCP transport (no request leaves).
 * Run it twice: schema owner (TEST_DATABASE_URL) and the restricted role (TEST_RUNTIME_DATABASE_URL = aicos_app).
 *
 *   P1  a priced MCP connector tool and a reference paid tool leave identical traces: card amount, refusals (budget share too
 *       small, run paid-call cap, no budget share, not sequential, hierarchical, provider spend cap), spend rows and settlement
 *   P2  the MCP call runs exactly once after approval, settles from the reported cost (min(actual, estimate)), paidBy tenant
 *   P3  a run started by a webhook gets the same spend limit and the same denial as one started by hand (origin is not read)
 *   P4  with exact-action approval off a priced connector call is refused at the connector, nothing sent
 *   P6  the plan bar of paid tools and an unfinished subscription check refuse a priced connector too (ENT-06 e)
 *   P7  two runs, two approved cards on one install, replayed at once: one call, one spend row (ENT-06 e)
 *   P5  an unpriced connector that reports a cost is recorded and capped; its next call is refused before the wire
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from "vitest";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { approvalPauseText } from "../../modules/agent/approval-pause";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed, decider } from "./db-harness";

bindEnvToTestDb();

const wire = vi.hoisted(() => ({ calls: [] as Array<{ url: string; tool: string }>, costUsd: 1.25 as number | undefined, hold: null as Promise<void> | null }));
vi.mock("../../lib/mcp", () => ({
  callTool: async (url: string, _auth: string, _creds: unknown, tool: string) => {
    wire.calls.push({ url, tool });
    if (wire.hold) await wire.hold;
    return { content: [{ type: "text", text: "done" }], ...(wire.costUsd === undefined ? {} : { meta: { costUsd: wire.costUsd } }) };
  },
}));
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

const d = hasTestDb ? describe : describe.skip;
const ENV = ["MCP_SPEND_PARITY", "EXACT_ACTION_APPROVAL", "PROVIDER_SPEND_CAP"] as const;
const CAP_USD = 4;
const SERVER = "https://mcp.ent06.example.test";

d("ENT-06: budget and approval parity for MCP and public API work", () => {
  let db: PrismaClient;
  let seed: Seed;
  let slug: string;
  let freeSlug: string;
  let installId: string;
  let freeInstallId: string;
  let executeToolRaw: typeof import("../../modules/agent/tool-executor").executeTool;
  let runApprovedPausedCalls: typeof import("../../modules/pipeline/approved-calls").runApprovedPausedCalls;
  let createPaidSpend: typeof import("../../modules/approval/paid-spend").createPaidSpend;
  let loadSpendBudget: typeof import("../../modules/approval/paid-spend").loadSpendBudget;
  let listConnectorToolsForTenant: typeof import("../../modules/marketplace/dynamic-tools").listConnectorToolsForTenant;
  let MAX_PAID: number;
  let inTenant: <T>(fn: () => Promise<T>) => Promise<T>;
  const executeTool = ((...a: Parameters<typeof executeToolRaw>) => inTenant(() => executeToolRaw(...a))) as typeof executeToolRaw;
  const saved: Record<string, string | undefined> = {};
  const refHandler = vi.fn(async () => ({ ok: true, costUsd: 1.25 }));

  beforeAll(async () => {
    db = makeClient();
    await db.$connect();
    seed = await seedTenant(db, "ent06");
    const suffix = randomUUID().slice(0, 8);
    slug = `ent06-paid-${suffix}`;
    freeSlug = `ent06-free-${suffix}`;
    const { encrypt } = await import("../../lib/encryption");
    const { connectorAad } = await import("../../modules/marketplace/connector-lifecycle");
    const manifest = [{ name: "lookup_item", description: "Look up one item", inputSchema: { type: "object" } }];
    for (const [s, cap] of [[slug, CAP_USD], [freeSlug, null]] as const) {
      const connector = await db.connector.create({
        data: { slug: s, name: s, vendor: "synthetic", description: "ENT-06 synthetic connector", mcpServerUrl: SERVER, authMethod: "API_KEY", toolsManifest: manifest as never },
      });
      const inst = await db.tenantConnector.create({
        data: {
          tenantId: seed.tenantId, connectorId: connector.id, audience: SERVER, cachedToolsManifest: manifest as never,
          encryptedCredentials: encrypt(JSON.stringify({ apiKey: "synthetic-not-a-key" }), connectorAad(seed.tenantId, connector.id)),
          ...(cap === null ? {} : { spendCapUsd: cap }),
        },
      });
      if (s === slug) installId = inst.id; else freeInstallId = inst.id;
    }
    const { runWithTenant } = await import("../../lib/tenant-context");
    inTenant = (fn) => runWithTenant(seed.tenantId, fn);
    ({ executeTool: executeToolRaw } = await import("../../modules/agent/tool-executor"));
    ({ runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls"));
    ({ createPaidSpend, loadSpendBudget, MAX_PAID_CALLS_PER_RUN: MAX_PAID } = await import("../../modules/approval/paid-spend"));
    ({ listConnectorToolsForTenant } = await import("../../modules/marketplace/dynamic-tools"));
  });
  afterAll(async () => {
    await dropTenants(db, [seed.tenantId]);
    await db.connector.deleteMany({ where: { slug: { in: [slug, freeSlug] } } });
    await db.$disconnect();
  });
  beforeEach(async () => {
    for (const k of ENV) saved[k] = process.env[k];
    process.env.MCP_SPEND_PARITY = "true";
    process.env.EXACT_ACTION_APPROVAL = "true";
    delete process.env.PROVIDER_SPEND_CAP;
    wire.calls = [];
    wire.costUsd = 1.25;
    refHandler.mockClear();
    await db.tenantConnector.update({ where: { id: installId }, data: { spendUsd: 0, spendCapUsd: CAP_USD } });
    await db.tenantConnector.update({ where: { id: freeInstallId }, data: { spendUsd: 0, spendCapUsd: null } });
  });
  afterEach(() => {
    for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  });

  const mcpName = () => `mcp_${slug}_lookup_item`;
  /** The offered tools: the priced connector tool, the unpriced one and a reference paid tool with the same estimate. */
  async function toolsMap() {
    const listed = await inTenant(() => listConnectorToolsForTenant(seed.tenantId));
    const map = new Map(listed.map((t) => [t.name, t]));
    map.set("ref_paid", {
      name: "ref_paid", description: "reference paid tool", inputSchema: { type: "object", properties: {} },
      meta: { requiresApproval: true, riskLevel: "high", moneyTouching: true, paidBy: "tenant", estimateCostUsd: () => CAP_USD },
      handler: refHandler,
    } as never);
    return map;
  }
  async function newRun(trigger = "manual", budgetUsd: number | null = 10) {
    const run = await db.run.create({
      data: { id: randomUUID(), pipelineId: seed.pipelineId, status: "RUNNING", tenantId: seed.tenantId, workspaceId: seed.companyId, trigger, ...(budgetUsd === null ? {} : { budgetUsd }) },
    });
    const step = await db.runStep.create({ data: { runId: run.id, stepIndex: 0, name: "s", status: "RUNNING", reasoning: "", input: {} as never, startedAt: new Date() } });
    return { runId: run.id, stepId: step.id, startedAt: step.startedAt };
  }
  /** The spend share the sequential executor builds for a run (loadSpendBudget → createPaidSpend). */
  async function shareOf(r: { runId: string; stepId: string; startedAt: Date | null }) {
    const run = await db.run.findUniqueOrThrow({ where: { id: r.runId }, select: { budgetUsd: true, jobBudget: true, costUsd: true } });
    const b = await inTenant(() => loadSpendBudget(db as never, { tenantId: seed.tenantId, runId: r.runId, currentStep: { id: r.stepId, startedAt: r.startedAt }, run, priorCostUsd: 0 }));
    return { budget: b, spend: b.limitMicros === null ? undefined : createPaidSpend({ limitMicros: b.limitMicros, seedMicros: b.seedMicros, loopLlmMicros: () => 0, onCharge: () => {} }) };
  }
  const ctxOf = (r: { runId: string; stepId: string }, extraTools: Map<string, unknown>, spend: unknown, over: Record<string, unknown> = {}) =>
    ({ runId: r.runId, runStepId: r.stepId, companyId: seed.companyId, tenantId: seed.tenantId, autonomy: "AUTONOMOUS", sequential: true, spend, extraTools, ...over }) as never;
  const rowsOf = (runId: string, action: string) => db.activityLog.findMany({ where: { tenantId: seed.tenantId, resourceId: runId, action }, orderBy: { createdAt: "asc" } });
  const strip = (s: string | undefined, name: string) => (s ?? "").split(name).join("<tool>");
  /** Run one tool in a fresh run under `over` and return a name-independent trace. */
  async function trace(name: string, over: Record<string, unknown> = {}, budgetUsd: number | null = 10, prep?: (runId: string) => Promise<void>) {
    const r = await newRun("manual", budgetUsd);
    if (prep) await prep(r.runId);
    const { spend } = await shareOf(r);
    const out = await executeTool(name, {}, ctxOf(r, await toolsMap(), spend, over));
    const cards = await db.approval.findMany({ where: { runId: r.runId, tenantId: seed.tenantId } });
    return {
      status: out.status, error: strip(out.error, name), paidRefused: out.paidRefused ?? false,
      cards: cards.map((c) => ({ type: c.type, amountUsd: Number(c.amountUsd), status: c.status })),
      spendRows: (await rowsOf(r.runId, "tool.spend")).length,
    };
  }

  it("P1 identical traces: card, too-small budget share, run cap, no share, not sequential, hierarchical, provider cap", async () => {
    const cases: Array<[string, Record<string, unknown>, number | null, ((runId: string) => Promise<void>)?]> = [
      ["card", {}, 10],
      ["share below the estimate", {}, 1],
      ["unknown run budget", {}, null],
      ["no budget share", { spend: undefined }, 10],
      ["not sequential", { sequential: false }, 10],
      ["hierarchical", { hierarchical: true }, 10],
      ["run paid-call cap", {}, 10, async (runId) => {
        for (let i = 0; i < MAX_PAID; i++) {
          await db.activityLog.create({ data: { tenantId: seed.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: runId,
            details: { spendId: randomUUID(), runId, toolName: "other", estimatedMicros: 1, paidBy: "tenant" } as never } });
        }
      }],
    ];
    for (const [label, over, budget, prep] of cases) {
      const ref = await trace("ref_paid", over, budget, prep);
      const mcp = await trace(mcpName(), over, budget, prep);
      expect(mcp, label).toEqual(ref);
    }
    // under the provider spend cap every paid tool is refused; the priced connector tool is not even offered
    process.env.PROVIDER_SPEND_CAP = "true";
    const ref = await trace("ref_paid");
    const mcp = await trace(mcpName());
    expect(ref).toMatchObject({ status: "FAILED", cards: [], spendRows: 0 });
    expect(mcp).toMatchObject({ status: "FAILED", cards: [], spendRows: 0 });
    expect((await toolsMap()).has(mcpName())).toBe(false);
    expect(wire.calls).toHaveLength(0);
    expect(refHandler).not.toHaveBeenCalled();
  });

  it("P2 card → approve → ONE MCP call, spend row paidBy tenant, settled from the reported cost, a second replay never runs it", async () => {
    const tools = await toolsMap();
    const r = await newRun();
    const { spend } = await shareOf(r);
    const first = await executeTool(mcpName(), {}, ctxOf(r, tools, spend));
    expect(first.status, first.error).toBe("PENDING_APPROVAL");
    const card = await db.approval.findUniqueOrThrow({ where: { id: first.approvalId!, tenantId: seed.tenantId } });
    expect(Number(card.amountUsd)).toBe(CAP_USD);
    expect(card.type).toBe("SPEND");
    expect(wire.calls).toHaveLength(0);
    await db.approval.update({ where: { id: card.id, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
    await db.run.update({ where: { id: r.runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
    const replay = async () => inTenant(() => runApprovedPausedCalls({
      runId: r.runId, runStepId: r.stepId, tenantId: seed.tenantId, companyId: seed.companyId, autonomy: "AUTONOMOUS",
      allowedToolNames: [], extraTools: tools, spend, approvalIds: [card.id],
      messages: [{ role: "user", content: "go" }, { role: "tool", toolCallId: "c1", content: JSON.stringify({ error: approvalPauseText(card.id) }) }] as never,
    } as never));
    const rep = await replay();
    expect(rep.outcomes[0].state, JSON.stringify(rep)).toBe("RAN");
    expect(wire.calls).toEqual([{ url: SERVER, tool: "lookup_item" }]);
    await replay();
    expect(wire.calls).toHaveLength(1);
    const spendRows = await rowsOf(r.runId, "tool.spend");
    expect(spendRows).toHaveLength(1);
    expect(spendRows[0].details).toMatchObject({ toolName: mcpName(), paidBy: "tenant" });
    expect((await rowsOf(r.runId, "tool.spend.result"))[0].details).toMatchObject({ outcome: "completed" });
    expect(await rowsOf(r.runId, "tool.spend.adjust")).toHaveLength(1);
    const inst = await db.tenantConnector.findUniqueOrThrow({ where: { id: installId } });
    expect(Number(inst.spendUsd)).toBe(1.25);
  });

  it("P3 a webhook-started run gets the same spend limit and the same refusals as a manual one", async () => {
    const manual = await newRun("manual", 1);
    const hook = await newRun("webhook:order.created", 1);
    const a = await shareOf(manual);
    const b = await shareOf(hook);
    expect(b.budget).toEqual(a.budget);
    const tools = await toolsMap();
    const outA = await executeTool(mcpName(), {}, ctxOf(manual, tools, a.spend));
    const outB = await executeTool(mcpName(), {}, ctxOf(hook, tools, b.spend));
    expect({ ...outB, durationMs: 0 }).toEqual({ ...outA, durationMs: 0 });
    expect(outA).toMatchObject({ status: "FAILED", paidRefused: true });
    const big = await newRun("webhook:order.created", 10);
    const c = await shareOf(big);
    expect((await executeTool(mcpName(), {}, ctxOf(big, tools, c.spend))).status).toBe("PENDING_APPROVAL");
    expect(wire.calls).toHaveLength(0);
  });

  it("P4 exact-action approval off: the priced connector tool is not offered, and an earlier offer is refused at the connector", async () => {
    const offeredEarlier = await toolsMap();
    delete process.env.EXACT_ACTION_APPROVAL;
    const tools = await toolsMap();
    expect(tools.has(mcpName())).toBe(false);
    const r = await newRun();
    const out = await executeTool(mcpName(), {}, ctxOf(r, tools, undefined));
    expect(out.status).toBe("FAILED");
    expect(await db.approval.count({ where: { runId: r.runId, tenantId: seed.tenantId } })).toBe(0);
    // a stale offer: the executor may pause on a plain approval, but the connector never dispatches
    const { executeMcpTool } = await import("../../modules/marketplace/dynamic-tools");
    const direct = await inTenant(() => executeMcpTool(seed.tenantId, slug, "lookup_item", {}, undefined, undefined, { listedCeilingUsd: CAP_USD }));
    expect(direct).toMatchObject({ status: "FAILED", error: expect.stringMatching(/exact-action approval/) });
    expect(offeredEarlier.has(mcpName())).toBe(true);
    expect(wire.calls).toHaveLength(0);
    expect(await rowsOf(r.runId, "tool.spend")).toHaveLength(0);
  });

  it("P6 the plan without paid tools refuses the priced connector tool, before a card and at the replay", async () => {
    const tools = await toolsMap();
    const r = await newRun();
    const { spend } = await shareOf(r);
    TIERS.paid = false;
    try {
      const out = await executeTool(mcpName(), {}, ctxOf(r, tools, spend));
      expect(out).toMatchObject({ status: "FAILED", paidRefused: true, error: expect.stringMatching(/plan/i) });
      expect(await db.approval.count({ where: { runId: r.runId, tenantId: seed.tenantId } })).toBe(0);
      TIERS.paid = true;
      const card = await executeTool(mcpName(), {}, ctxOf(r, tools, spend));
      expect(card.status, card.error).toBe("PENDING_APPROVAL");
      await db.approval.update({ where: { id: card.approvalId!, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      await db.run.update({ where: { id: r.runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
      TIERS.paid = false;
      const replay = await executeTool(mcpName(), {}, ctxOf(r, tools, spend, { replayApproved: true, replayApprovalId: card.approvalId }));
      expect(replay).toMatchObject({ status: "FAILED", paidRefused: true });
      expect((await db.approval.findUniqueOrThrow({ where: { id: card.approvalId!, tenantId: seed.tenantId } })).consumedAt).toBeNull();
    } finally { TIERS.paid = true; }
    expect(wire.calls).toHaveLength(0);
  });

  it("P7 two runs use their approved cards on one install at the same moment: one call, one spend row", async () => {
    const tools = await toolsMap();
    const runs = [];
    for (let i = 0; i < 2; i++) {
      const r = await newRun();
      const { spend } = await shareOf(r);
      const card = await executeTool(mcpName(), {}, ctxOf(r, tools, spend));
      expect(card.status, card.error).toBe("PENDING_APPROVAL");
      await db.approval.update({ where: { id: card.approvalId!, tenantId: seed.tenantId }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      await db.run.update({ where: { id: r.runId, tenantId: seed.tenantId }, data: { status: "RUNNING" } });
      runs.push({ r, spend, approvalId: card.approvalId! });
    }
    let release!: () => void;
    wire.hold = new Promise<void>(resolve => { release = resolve; });
    try {
      const replays = runs.map(({ r, spend, approvalId }) =>
        executeTool(mcpName(), {}, ctxOf(r, tools, spend, { replayApproved: true, replayApprovalId: approvalId })));
      // the loser answers while the winner is still at the connector
      const loser = await Promise.race(replays);
      expect(loser).toMatchObject({ status: "FAILED", error: expect.stringMatching(/still running/) });
      release();
      expect((await Promise.all(replays)).map(o => o.status).sort()).toEqual(["COMPLETED", "FAILED"]);
    } finally { release(); wire.hold = null; }
    expect(wire.calls).toHaveLength(1);
    const rows = await Promise.all(runs.map(({ r }) => rowsOf(r.runId, "tool.spend")));
    expect(rows.flat()).toHaveLength(1);
    const cards = await db.approval.findMany({ where: { id: { in: runs.map(x => x.approvalId) }, tenantId: seed.tenantId } });
    expect(cards.filter(c => c.consumedAt)).toHaveLength(1);
  });

  it("P5 an unpriced connector that reports a cost is recorded and capped; the next call is refused before the wire", async () => {
    const tools = await toolsMap();
    const free = `mcp_${freeSlug}_lookup_item`;
    expect(tools.get(free)!.meta).toMatchObject({ requiresApproval: false });
    const r = await newRun();
    const first = await executeTool(free, {}, ctxOf(r, tools, undefined));
    expect(first.status, first.error).toBe("COMPLETED");
    expect(wire.calls).toHaveLength(1);
    const inst = await db.tenantConnector.findUniqueOrThrow({ where: { id: freeInstallId } });
    expect(Number(inst.spendCapUsd)).toBe(1.25);
    const rows = await rowsOf(r.runId, "mcp.cost.unpriced");
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ installId: freeInstallId, costUsd: 1.25, runId: r.runId });
    // capped now = priced with its cap reached: the stale offer is refused before the wire, a fresh listing no longer offers it
    const stale = await executeTool(free, {}, ctxOf(r, tools, undefined));
    expect(JSON.stringify(stale.output ?? stale.error)).toMatch(/changed its price/);
    expect(wire.calls).toHaveLength(1);
    expect((await toolsMap()).has(free)).toBe(false);
    expect(wire.calls).toHaveLength(1);
  });
});
