/**
 * CAPPED_CONNECTOR_CALLS: a priced connector call under the provider spend cap (modules/marketplace/connector-spend.md). Real Postgres,
 * the real approval gate, reservation, replay, settlement and model admission; provider identity, the MCP transport and the model
 * provider are fakes (nothing leaves). Runs as the schema owner and as aicos_app.
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { barrier, bindEnvToTestDb, decider, dropTenants, hasTestDb, makeClient, seedRun, seedTenant, type Seed, waitOutMonthEnd } from "./db-harness";

bindEnvToTestDb();
const subject = "a".repeat(64);
vi.mock("../../modules/marketplace/github-subject", async original => ({
  ...await original<typeof import("../../modules/marketplace/github-subject")>(), githubSubject: vi.fn(async () => subject),
}));
const wire = vi.hoisted(() => vi.fn());
vi.mock("../../lib/mcp", async original => ({ ...await original<typeof import("../../lib/mcp")>(), callTool: wire }));
const model = vi.hoisted(() => vi.fn());
vi.mock("../../lib/ssrf", async original => ({ ...await original<typeof import("../../lib/ssrf")>(), safeExternalFetch: model }));
vi.mock("../../modules/agent/tool-policy-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/tool-policy-config")>();
  // the real table has paid:false on every plan: open here
  const tiers = new Proxy(actual.TOOL_TIERS_BY_PLAN as object, {
    get: (t, k) => (k === "INDIVIDUAL" || k === "TEAM" ? { ...((t as Record<string, object>)[k]), paid: true } : (t as Record<string, unknown>)[k as string]),
  });
  return { ...actual, TOOL_TIERS_BY_PLAN: tiers };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));
/** The month the reserving look at the limits answers with, `times` times: the month turned right after it. */
const turn = vi.hoisted(() => ({ times: 0, start: new Date(0), pauseMs: 0, beforeCommit: undefined as (() => Promise<unknown>) | undefined }));
vi.mock("../../lib/connector-ceiling", async original => {
  const real = await original<typeof import("../../lib/connector-ceiling")>();
  return { ...real, connectorReserved: async (...a: Parameters<typeof real.connectorReserved>) => {
    await real.connectorReserved(...a);
    await turn.beforeCommit?.();
  }, connectorRoom: async (...a: Parameters<typeof real.connectorRoom>) => {
    const room = await real.connectorRoom(...a);
    if (a[3].reserve && turn.pauseMs) await new Promise(done => setTimeout(done, turn.pauseMs));
    return room.ok && a[3].reserve && turn.times > 0 && turn.times-- ? { ...room, start: turn.start } : room;
  } };
});

const CAP = 4, M = 1_000_000;
const FLAGS = { MCP_RUN_AUTHORITY: "true", MCP_SPEND_PARITY: "true", EXACT_ACTION_APPROVAL: "true", PROVIDER_SPEND_CAP: "true", CONNECTOR_SPEND_TABLE: "true",
  CAPPED_CONNECTOR_CALLS: "true" };

describe.skipIf(!hasTestDb)("paid connector calls under the provider spend cap", () => {
  waitOutMonthEnd();
  let db: PrismaClient;
  const tenants: string[] = [];
  const slugs: string[] = [];
  let changes = 100;
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let executeTool: typeof import("../../modules/agent/tool-executor").executeTool;

  beforeAll(async () => {
    db = makeClient();
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ executeTool } = await import("../../modules/agent/tool-executor"));
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.connector.deleteMany({ where: { slug: { in: slugs } } });
    await db.$disconnect();
  });
  beforeEach(() => {
    for (const [k, v] of Object.entries(FLAGS)) vi.stubEnv(k, v);
    wire.mockReset().mockResolvedValue({ content: [{ type: "text", text: "done" }], meta: { costUsd: 1.25 } });
    model.mockReset().mockImplementation(async () => new Response(JSON.stringify({ model: "deepseek-chat",
      choices: [{ message: { content: "done" }, finish_reason: "stop" }], usage: { prompt_tokens: 30, completion_tokens: 10 } }),
      { status: 200, headers: { "content-type": "application/json" } }));
    turn.times = 0;
    turn.pauseMs = 0;
    turn.beforeCommit = undefined;
  });
  afterEach(() => vi.unstubAllEnvs());

  /** One account whose company may spend `monthUsd` in a month (null: no limit). */
  async function account(monthUsd: number | null = 100) {
    const seed: Seed = await seedTenant(db, "capconn");
    const { tenantId, companyId } = seed;
    tenants.push(tenantId);
    if (monthUsd !== null) await db.company.update({ where: { id: companyId }, data: { config: { monthlyBudgetUsd: monthUsd } } });
    const accountId = randomUUID();
    await db.user.create({ data: { id: accountId, tenantId, role: "ADMIN", email: accountId + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId: accountId, role: "OWNER" } });
    await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
    await db.userAIConfig.create({ data: { tenantId, provider: "DEEPSEEK", model: "deepseek-chat", encryptedApiKey: "synthetic-not-a-key", isDefault: true } });
    return { ...seed, seed, accountId };
  }
  type Account = Awaited<ReturnType<typeof account>>;

  /** A run of that account at work on one step, with a priced connector of its own. */
  async function work(on: Account, budgetUsd: number | null = 20, capUsd: number | null = CAP, markedFree = false, costReported = false) {
    const { tenantId, companyId, pipelineId, accountId } = on;
    const slug = "capconn-" + randomUUID().slice(0, 8);
    slugs.push(slug);
    const toolName = `mcp_${slug}_read`;
    const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "t", tools: [toolName] } });
    const connector = await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: "https://api.githubcopilot.com/mcp/" } });
    const { encrypt } = await import("../../lib/encryption");
    const install = await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, spendCapUsd: capUsd, markedFree, costReported, scopes: ["read"],
      encryptedCredentials: encrypt(JSON.stringify({ apiKey: "synthetic-only" }), tenantId + "|tenant_connector|" + connector.id),
      audience: "https://api.githubcopilot.com", cachedToolsManifest: [{ name: "read", description: "Read data" }] } });
    const target = { tenantId, accountId, companyId, agentId: agent.id, installationId: install.id, toolName };
    const { observeMcpTarget } = await import("../../modules/marketplace/tool-authority");
    const sourceRevision = await db.$transaction(tx => observeMcpTarget(tx, target), { isolationLevel: "RepeatableRead" });
    const at = new Date(), expiresAt = new Date(Date.now() + 60_000);
    const shared = { tenantId, accountId, agentId: agent.id, installationId: install.id, toolName, providerAccountRef: subject, sourceRevision,
      baseline: "require-approval", restriction: "require-approval", grantRef: "CHG-" + ++changes, expiresAt };
    const binding = await db.mcpBinding.create({ data: { ...shared, grantedBy: "operator.alpha", grantedAt: at } });
    await db.mcpBindingGrant.create({ data: { ...shared, bindingId: binding.id, action: "issue", operatorId: "operator.alpha", recordedAt: at } });
    const { markManualMcpStart } = await import("../../modules/marketplace/run-actor");
    const { tenantTx } = await import("../../lib/db");
    const inTenant = <T>(fn: () => Promise<T>) => runWithTenant(tenantId, fn);
    const run = await inTenant(() => tenantTx(async tx => {
      await markManualMcpStart(tx, accountId);
      return tx.run.create({ data: { tenantId, pipelineId, workspaceId: companyId, ownerUserId: accountId, status: "PENDING", ...(budgetUsd === null ? {} : { budgetUsd }) } });
    }));
    await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
    const startedAt = new Date();
    const step = await db.runStep.create({ data: { startedAt, runId: run.id, agentId: agent.id, status: "RUNNING", name: "Read", stepIndex: 0, reasoning: "synthetic" } });
    const scope = { tenantId, companyId, claimMs: startedAt.getTime(), runId: run.id, runStepId: step.id };
    const bind = () => inTenant(async () => {
      const { listConnectorToolsForTenant } = await import("../../modules/marketplace/dynamic-tools");
      const { bindRunTools } = await import("../../modules/marketplace/tool-authority");
      if (process.env.MCP_RUN_AUTHORITY !== "true") return (await listConnectorToolsForTenant(tenantId)).filter(t => t.name === toolName);
      return bindRunTools(scope, agent.id, await listConnectorToolsForTenant(tenantId));
    });
    const [tool] = await bind();
    const charges: number[] = [];
    const call = async (over: object = {}, input: unknown = { q: "one" }, name = toolName) => {
      const { createPaidSpend, loadSpendBudget } = await import("../../modules/approval/paid-spend");
      const row = await db.run.findUniqueOrThrow({ where: { id: run.id }, select: { budgetUsd: true, jobBudget: true, costUsd: true } });
      const share = await inTenant(() => loadSpendBudget(db as never, { tenantId, runId: run.id, currentStep: step, run: row, priorCostUsd: 0 }));
      const spend = createPaidSpend({ ...share, loopLlmMicros: () => 0, onCharge: m => { charges.push(m); } });
      const context = { ...scope, sequential: true as const, extraTools: new Map(tool ? [[toolName, tool]] : []), spend, ...over };
      return inTenant(() => executeTool(name, input, context as Parameters<typeof executeTool>[2]));
    };
    /** The card is approved: what is left is the call itself. */
    const approved = async (input: unknown = { q: "one" }) => {
      const asked = await call({}, input);
      expect(asked.status, asked.error).toBe("PENDING_APPROVAL");
      const id = asked.approvalId!;
      await db.approval.update({ where: { id }, data: { status: "APPROVED", decidedBy: await decider(db, on.seed), decidedAt: new Date() } });
      await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
      return { id, go: () => call({ replayApproved: true, replayApprovalId: id }, input) };
    };
    /** What counts now against each limit, in micro-dollars, as the next call reads it. */
    const counted = async () => {
      const { connectorRoom } = await vi.importActual<typeof import("../../lib/connector-ceiling")>("../../lib/connector-ceiling");
      const room = await db.$transaction(tx => connectorRoom(tx, scope, 1, { reserve: false, waiting: true }));
      if (!room.ok) throw new Error(room.error);
      return Object.fromEntries(Object.entries(room.balances).map(([k, b]) => [k, Number(b.spent + b.open)]));
    };
    /** One model call of this step through the real admission. `budgetUsd` is the loop's own share. */
    const think = async () => {
      const { runProviderAgentLoop } = await import("../../modules/agent/claude");
      const { tenantKeyProviderAuthority } = await import("../../lib/provider-authority");
      const { runWithoutTenant } = await import("../../lib/tenant-context");
      return runWithoutTenant("worker:pipeline-runs", () => runProviderAgentLoop({
        systemPrompt: "test", userMessage: "hello", toolNames: [], tenantId, maxTurns: 1, maxTokens: 20_000, budgetUsd: 1,
        govContext: { tenantId, companyId, runId: run.id, runStepId: step.id, claimStartedAt: startedAt, providerAuthority: tenantKeyProviderAuthority() },
      }, { provider: "DEEPSEEK", model: "deepseek-chat", apiKey: "synthetic" }, { source: "byok-default" }));
    };
    const rows = (action: string) => db.activityLog.findMany({ where: { tenantId, resourceId: run.id, action } });
    return { ...scope, tool, toolName, install, bind, call, approved, counted, think, rows, charges,
      cards: () => db.approval.findMany({ where: { runId: run.id } }) };
  }
  const all = (micros: number) => ({ tenant: micros, company: micros, project: micros, run: micros, job: micros, agent: micros });
  const until = async (ok: () => boolean) => { for (let n = 0; n < 400 && !ok(); n++) await new Promise(r => setTimeout(r, 25)); expect(ok()).toBe(true); };

  it("asks first, reserves the estimate before the call and settles the real cost for every limit", async () => {
    const t = await work(await account());
    expect(t.tool?.meta).toMatchObject({ paidBy: "tenant", moneyTouching: true, requiresApproval: true });
    const { go } = await t.approved();
    expect(wire).not.toHaveBeenCalled();
    expect(await t.counted()).toEqual(all(0));
    let during: unknown;
    wire.mockImplementation(async () => { during = await t.counted(); return { content: [], meta: { costUsd: 1.25 } }; });
    expect(await go()).toMatchObject({ status: "COMPLETED" });
    expect(during).toEqual(all(CAP * M));
    expect(await t.counted()).toEqual(all(1.25 * M));
    expect(t.charges).toEqual([1.25 * M]);
    // The step cost then shows the same money: it is not counted twice.
    await db.runStep.update({ where: { id: t.runStepId }, data: { costUsd: 1.25 } });
    await db.run.update({ where: { id: t.runId }, data: { costUsd: 1.25 } });
    expect(await t.counted()).toEqual(all(1.25 * M));
  });

  it("FREE_CONNECTOR_MARK: a permission gives a connector without a cap only when it is marked as free and never reported a cost", async () => {
    vi.stubEnv("FREE_CONNECTOR_MARK", "false");
    const unmarked = await work(await account(), 20, null);
    expect(unmarked.tool).toBeDefined();
    const { bindRunTools } = await import("../../modules/marketplace/tool-authority");
    vi.stubEnv("FREE_CONNECTOR_MARK", "true");
    // The list leaves it out already; the permission is asked again at each call, on its own.
    const again = (t: Awaited<ReturnType<typeof work>>, agentId: string) => runWithTenant(t.tenantId, () => bindRunTools(t, agentId, [t.tool!]));
    const agentOf = async (t: { runStepId: string }) => (await db.runStep.findUniqueOrThrow({ where: { id: t.runStepId } })).agentId!;
    expect(await again(unmarked, await agentOf(unmarked))).toEqual([]);
    expect(await unmarked.call()).toMatchObject({ status: "FAILED" });
    expect(await unmarked.cards()).toEqual([]);
    // Nor does a mark open one whose cost was noted. The permission is issued for this very row, so only the note closes it.
    vi.stubEnv("FREE_CONNECTOR_MARK", "false");
    const noted = await work(await account(), 20, null, true, true);
    expect(await again(noted, await agentOf(noted))).toHaveLength(1);
    vi.stubEnv("FREE_CONNECTOR_MARK", "true");
    expect(await again(noted, await agentOf(noted))).toEqual([]);
    expect(await noted.call()).toMatchObject({ status: "FAILED" });
    expect(await noted.cards()).toEqual([]);

    const free = await work(await account(), 20, null, true);
    expect(free.tool?.meta).not.toHaveProperty("estimateCostUsd");
    expect(await again(free, await agentOf(free))).toHaveLength(1);
    wire.mockResolvedValue({ content: [] });
    const { go } = await free.approved();
    expect(await go()).toMatchObject({ status: "COMPLETED" });
    await db.tenantConnectorSpend.update({ where: { installationId: free.install.id }, data: { spendUsd: 0.5 } });
    expect(await again(free, await agentOf(free))).toEqual([]);
    // The cost is read for the mark alone too.
    vi.stubEnv("MCP_SPEND_PARITY", "false");
    expect(await again(free, await agentOf(free))).toEqual([]);
    await db.tenantConnectorSpend.update({ where: { installationId: free.install.id }, data: { spendUsd: 0 } });
    expect(await again(free, await agentOf(free))).toHaveLength(1);
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    expect(wire).toHaveBeenCalledTimes(1);

    const priced = await work(await account());
    expect(priced.tool?.meta).toMatchObject({ paidBy: "tenant" });
  });

  it("with the switch off no paid connector is offered, asked for or called under the cap", async () => {
    vi.stubEnv("CAPPED_CONNECTOR_CALLS", "false");
    const t = await work(await account());
    expect(t.tool).toBeUndefined();
    vi.stubEnv("CAPPED_CONNECTOR_CALLS", "true");
    const [tool] = await t.bind();
    vi.stubEnv("CAPPED_CONNECTOR_CALLS", "false");
    expect(await t.call({ extraTools: new Map([[t.toolName, tool]]) })).toMatchObject({ status: "FAILED" });
    expect(await t.cards()).toEqual([]);
    expect(wire).not.toHaveBeenCalled();
  });

  it("the cap goes on while an approved call waits: refused and unspent without the switch, held to every limit with it", async () => {
    vi.stubEnv("PROVIDER_SPEND_CAP", "false");
    const on = await account(CAP + 1);
    const t = await work(on);
    const { id, go } = await t.approved();
    vi.stubEnv("PROVIDER_SPEND_CAP", "true");
    vi.stubEnv("CAPPED_CONNECTOR_CALLS", "false");
    expect(await go()).toMatchObject({ status: "FAILED" });
    vi.stubEnv("CAPPED_CONNECTOR_CALLS", "true");
    const other = await seedRun(db, on.seed, "COMPLETED");
    await db.run.update({ where: { id: other }, data: { costUsd: 2 } });
    expect(await go()).toMatchObject({ status: "FAILED", paidRefused: true, error: expect.stringMatching(/monthly spend limit of the company/) });
    expect(wire).not.toHaveBeenCalled();
    expect((await db.approval.findUniqueOrThrow({ where: { id } })).consumedAt).toBeNull();
    await db.run.update({ where: { id: other }, data: { costUsd: 0 } });
    expect(await go()).toMatchObject({ status: "COMPLETED" });
    expect((await t.rows("tool.spend"))[0].details).toMatchObject({ ceiling: true });
    expect(wire).toHaveBeenCalledTimes(1);
  });

  it("two runs at once at the edge of the monthly limit: one call goes out, the other approval stays unspent", async () => {
    const on = await account(CAP * 2 - 1);
    const [a, b] = [await work(on), await work(on)];
    const ready = [await a.approved(), await b.approved()];
    // The account has its fence row already, and each look at the limits stays open for a while: without the lock both would find room.
    await db.spendFence.upsert({ where: { tenantId: on.tenantId }, create: { tenantId: on.tenantId }, update: {} });
    turn.pauseMs = 400;
    const together = barrier(2);
    const results = await Promise.all(ready.map(async r => { await together(); return r.go(); }));
    expect(results.map(r => r.status).sort()).toEqual(["COMPLETED", "FAILED"]);
    expect(results.find(r => r.status === "FAILED")).toMatchObject({ paidRefused: true, error: expect.stringMatching(/monthly spend limit of the company/) });
    expect(wire).toHaveBeenCalledTimes(1);
    const lost = ready[results.findIndex(r => r.status === "FAILED")];
    expect((await db.approval.findUniqueOrThrow({ where: { id: lost.id } })).consumedAt).toBeNull();
    expect([...await a.rows("tool.spend"), ...await b.rows("tool.spend")]).toHaveLength(1);
    // 1.25 was the real cost, so there is room again for the one that was refused.
    expect(await lost.go()).toMatchObject({ status: "COMPLETED" });
    expect((await a.counted()).company).toBe(2.5 * M);
  });

  it("both limits hold in both directions between a connector call and a model call", async () => {
    // A model call holds its worst case, far less than a dollar here; beside an open connector call nothing is left for it.
    const on = await account(CAP);
    const [a, b] = [await work(on), await work(on)];
    const { go } = await a.approved();
    let release!: () => void;
    wire.mockImplementation(() => new Promise(done => { release = () => done({ content: [], meta: { costUsd: 1 } }); }));
    const open = go();
    await until(() => wire.mock.calls.length === 1);
    await expect(b.think()).rejects.toThrow(/spend blocked/i);
    expect(model).not.toHaveBeenCalled();
    release();
    expect(await open).toMatchObject({ status: "COMPLETED" });
    await b.think();
    expect(model).toHaveBeenCalledTimes(1);
    // What the model call cost now stands in the way of a second full reservation.
    expect(await b.call()).toMatchObject({ status: "FAILED", paidRefused: true, error: expect.stringMatching(/monthly spend limit/) });
    expect(await b.cards()).toEqual([]);
  });

  it("an open hold of a model call takes its room from a connector call", async () => {
    const on = await account(CAP);
    const [a, b] = [await work(on), await work(on)];
    const { go } = await a.approved();
    let answer: { status: string } | undefined;
    const real = model.getMockImplementation()!;
    model.mockImplementation(async (...x) => { answer = await go(); return real(...x); });
    await b.think();
    expect(answer).toMatchObject({ status: "FAILED", paidRefused: true });
    expect(wire).not.toHaveBeenCalled();
  });

  it("a worker that dies between the reservation and the result leaves the estimate counted, and the call is not repeated", async () => {
    const on = await account(CAP + 1);
    const [a, b] = [await work(on), await work(on)];
    const { go } = await a.approved();
    wire.mockImplementation(() => new Promise(() => {})); // never comes back: no result, no settlement, no cost on the step
    void go();
    await until(() => wire.mock.calls.length === 1);
    expect(await a.rows("tool.spend.result")).toEqual([]);
    expect(await a.counted()).toEqual(all(CAP * M));
    expect(await b.counted()).toMatchObject({ tenant: CAP * M, company: CAP * M, project: CAP * M, agent: 0, run: 0, job: 0 });
    expect(await b.call()).toMatchObject({ status: "FAILED", paidRefused: true });
    expect(await go()).toMatchObject({ status: "FAILED" });
    expect(wire).toHaveBeenCalledTimes(1);
    expect(await a.counted()).toEqual(all(CAP * M));
  });

  it("an error of the outside service and an unknown outcome keep the whole estimate counted", async () => {
    const { AppError } = await import("../../middleware/error");
    const { interrupted } = await import("../../lib/mcp-recovery");
    for (const failure of [new Error("the service answered 500"), new AppError(502, interrupted)]) {
      const t = await work(await account());
      const { go } = await t.approved();
      wire.mockRejectedValueOnce(failure);
      const result = await go();
      expect(result.status).toBe("FAILED");
      expect(await t.rows("tool.spend.result")).toHaveLength(1);
      expect(await t.rows("tool.spend.adjust")).toEqual([]);
      expect(await t.counted()).toEqual(all(CAP * M));
      expect(t.charges).toEqual([CAP * M]);
    }
  });

  it("an answer marked as an error keeps the estimate counted: the outside service was asked", async () => {
    const t = await work(await account());
    const { go } = await t.approved();
    wire.mockResolvedValue({ content: [{ type: "text", text: "not possible" }], isError: true });
    const result = await go();
    expect(result.status).toBe("FAILED");
    expect(result).not.toHaveProperty("notSent");
    expect(wire).toHaveBeenCalledTimes(1);
    expect(await t.rows("tool.spend.result")).toHaveLength(1);
    expect(await t.rows("tool.spend.adjust")).toEqual([]);
    expect(await t.counted()).toEqual(all(CAP * M));
    expect(t.charges).toEqual([CAP * M]);
  });

  it("a call without a reported cost keeps the estimate counted", async () => {
    const t = await work(await account());
    const { go } = await t.approved();
    wire.mockResolvedValue({ content: [] });
    expect(await go()).toMatchObject({ status: "COMPLETED" });
    expect(await t.counted()).toEqual(all(CAP * M));
    expect(t.charges).toEqual([CAP * M]);
  });

  it("a bill above the approved amount counts in full, also over a limit", async () => {
    const on = await account(CAP + 1);
    const [a, b] = [await work(on), await work(on)];
    const { go } = await a.approved();
    wire.mockResolvedValue({ content: [], meta: { costUsd: 7.5 } });
    expect(await go()).toMatchObject({ status: "COMPLETED" });
    expect(a.charges).toEqual([7.5 * M]);
    expect((await a.rows("tool.spend.result"))[0].details).toMatchObject({ billedMicros: 7.5 * M });
    await expect(b.think()).rejects.toThrow(/spend blocked/i);
    await db.company.update({ where: { id: on.companyId }, data: { config: { monthlyBudgetUsd: 100 } } });
    expect(await a.counted()).toEqual(all(7.5 * M));
  });

  it("a call refused before the outside service was asked gives its reservation back", async () => {
    const t = await work(await account());
    const { go } = await t.approved();
    // The last check before the outside service is asked fails after the row is written.
    const { githubSubject } = await import("../../modules/marketplace/github-subject");
    vi.mocked(githubSubject).mockRejectedValueOnce(new Error("identity not readable"));
    expect(await go()).toMatchObject({ status: "FAILED" });
    expect(wire).not.toHaveBeenCalled();
    expect(await t.counted()).toEqual(all(0));
    expect(t.charges.every(m => m === 0)).toBe(true);
  });

  it.each([[1000, 100], [CAP, CAP]])("a bill of 250 counts as 250: connector limit %i, approved %i", async (capUsd, approvedUsd) => {
    const on = await account(1_000);
    const t = await work(on, 500, capUsd);
    const { id, go } = await t.approved();
    expect(Number((await db.approval.findUniqueOrThrow({ where: { id } })).amountUsd)).toBe(approvedUsd);
    wire.mockResolvedValue({ content: [], meta: { costUsd: 250 } });
    expect(await go()).toMatchObject({ status: "COMPLETED" });
    expect(await t.counted()).toEqual(all(250 * M));
    expect((await t.rows("mcp.cost.over_estimate"))[0].details).toMatchObject({ costUsd: 250, estimateUsd: approvedUsd });
    expect(Number((await db.tenantConnectorSpend.findUniqueOrThrow({ where: { installationId: t.install.id } })).spendUsd)).toBe(250);
  });

  it.each([[Number.POSITIVE_INFINITY, 1_000_000], [5e12, 1_000_000], [-5, CAP], [Number.NaN, CAP], ["3", CAP]])(
    "a reported cost of %s is no bill: it makes no room and is written down", async (costUsd, countsUsd) => {
    const t = await work(await account(null), 100);
    const { go } = await t.approved();
    wire.mockResolvedValue({ content: [], meta: { costUsd } });
    expect(await go()).toMatchObject({ status: "COMPLETED" });
    // the run's own limit has no room any more after the largest one, so what counts is read from the record
    const { ceilingPaid } = await import("../../lib/uncovered-cost");
    expect((await db.$transaction(tx => ceilingPaid(tx, t.tenantId, null))).map(c => Number(c.micros))).toEqual([countsUsd * M]);
    // a correction may stand there, but never below the estimate
    for (const row of await t.rows("tool.spend.adjust")) expect(row.details).toMatchObject({ actualMicros: CAP * M });
    expect(await t.rows("mcp.cost.implausible")).toHaveLength(1);
    // the cost of the run stays writable
    await db.run.update({ where: { id: t.runId }, data: { costUsd: t.charges[0] / M } });
  });

  it("a bill that breaks a limit warns once, and one that stays below warns of nothing", async () => {
    const on = await account(8);
    const t = await work(on);
    const { go } = await t.approved();
    const warned = () => db.activityLog.findMany({ where: { tenantId: on.tenantId, action: { startsWith: "budget." } }, select: { action: true, resourceId: true } });
    wire.mockResolvedValue({ content: [], meta: { costUsd: 4.5 } });
    await go();
    expect(await warned()).toEqual([]);
    const u = await work(await account(8));
    const next = await u.approved();
    wire.mockResolvedValue({ content: [], meta: { costUsd: 9 } });
    await next.go();
    expect((await u.rows("budget.company.exhausted")).map(r => r.details)).toEqual([expect.objectContaining({ scopeId: u.companyId, periodStart: expect.any(String) })]);
    expect(await u.rows("budget.overrun")).toEqual([]);
  });

  it.each(["true", "false"])("a connector switched off between the reservation and the send (MCP_RUN_AUTHORITY %s): not done, given back", async authority => {
    vi.stubEnv("MCP_RUN_AUTHORITY", authority);
    const t = await work(await account());
    const { go } = await t.approved();
    turn.beforeCommit = () => db.tenantConnector.update({ where: { id: t.install.id }, data: { isEnabled: false } });
    expect(await go()).toMatchObject({ status: "FAILED", notSent: true });
    expect(wire).not.toHaveBeenCalled();
    expect(await t.rows("tool.spend")).toHaveLength(1);
    expect(await t.counted()).toEqual(all(0));
  });

  it("a call that never left is given back also when the run was cancelled meanwhile", async () => {
    const t = await work(await account());
    const { go } = await t.approved();
    const { githubSubject } = await import("../../modules/marketplace/github-subject");
    vi.mocked(githubSubject).mockImplementationOnce(async () => {
      await db.run.update({ where: { id: t.runId }, data: { status: "CANCELLED" } });
      throw new Error("identity not readable");
    });
    expect(await go()).toMatchObject({ status: "FAILED" });
    expect(wire).not.toHaveBeenCalled();
    expect(await t.counted()).toEqual(all(0));
  });

  it("the month overview counts a paid connector call once, during it and afterwards", async () => {
    const on = await account();
    const t = await work(on);
    const { go } = await t.approved();
    const { readBudgetLedger } = await import("../../modules/company/budget-ledger");
    const overview = async () => {
      const ledger = await db.$transaction(tx => readBudgetLedger(tx, { tenantId: on.tenantId, companyId: on.companyId }));
      return [Number(ledger!.company.spentUsd), Number(ledger!.tenant.spentUsd)];
    };
    let during: unknown;
    wire.mockImplementation(async () => { during = await overview(); return { content: [], meta: { costUsd: 1.25 } }; });
    await go();
    expect(during).toEqual([CAP, CAP]);
    expect(await overview()).toEqual([1.25, 1.25]);
  });

  it("the paid call of a deleted pipeline counts for its own company and the account, not for another company", async () => {
    const on = await account();
    const t = await work(on);
    const { go } = await t.approved();
    wire.mockResolvedValue({ content: [] });
    await go();
    const other = await db.company.create({ data: { tenantId: on.tenantId, name: "Other", slug: "other-" + randomUUID().slice(0, 8), status: "ACTIVE" } });
    await db.pipeline.delete({ where: { id: on.pipelineId } });
    const { uncoveredCost } = await import("../../lib/uncovered-cost");
    const now = new Date(), start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
    const spent = (scope: object) => db.$transaction(tx => uncoveredCost(tx, on.tenantId, scope, start)).then(Number);
    expect(await spent({})).toBe(CAP * M);
    expect(await spent({ companyId: on.companyId })).toBe(CAP * M);
    expect(await spent({ companyId: other.id })).toBe(0);
    // A row that names no scope keeps counting for everybody.
    await db.activityLog.create({ data: { tenantId: on.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: "gone",
      details: { runId: "gone", runStepId: "gone", toolName: t.toolName, estimatedMicros: M, ceiling: true } } });
    expect(await spent({ companyId: other.id })).toBe(M);
  });

  it("without MCP_RUN_AUTHORITY the same rules hold: asked first, reserved, settled, held to the limit, closed without the switch", async () => {
    vi.stubEnv("MCP_RUN_AUTHORITY", "false");
    const on = await account(CAP + 1);
    const [a, b] = [await work(on), await work(on)];
    const first = await a.approved(), second = await b.approved();
    expect(wire).not.toHaveBeenCalled();
    let during: unknown;
    wire.mockImplementation(async () => {
      during = await a.counted();
      expect(await second.go()).toMatchObject({ status: "FAILED", paidRefused: true, error: expect.stringMatching(/monthly spend limit of the company/) });
      return { content: [], meta: { costUsd: 1 } };
    });
    expect(await first.go()).toMatchObject({ status: "COMPLETED" });
    expect(during).toEqual(all(CAP * M));
    expect(await a.counted()).toEqual(all(1 * M));
    expect(wire).toHaveBeenCalledTimes(1);
    vi.stubEnv("CAPPED_CONNECTOR_CALLS", "false");
    expect(await b.bind()).toEqual([]);
    expect(await second.go()).toMatchObject({ status: "FAILED" });
    expect(wire).toHaveBeenCalledTimes(1);
  });

  it("without a price or with too little room nothing is asked for", async () => {
    const t = await work(await account());
    for (const estimate of [null, undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      const tool = { ...t.tool, meta: { ...t.tool.meta, estimateCostUsd: () => estimate } };
      expect(await t.call({ extraTools: new Map([[t.toolName, tool]]) }), String(estimate)).toMatchObject({ status: "FAILED" });
    }
    const small = await work(await account(CAP - 1));
    expect(await small.call()).toMatchObject({ status: "FAILED", paidRefused: true, error: expect.stringMatching(/monthly spend limit of the company/) });
    const noBudget = await work(await account(), null);
    expect(await noBudget.call()).toMatchObject({ status: "FAILED", paidRefused: true });
    for (const x of [t, small, noBudget]) {
      expect(await x.cards()).toEqual([]);
      expect(await x.rows("tool.spend")).toEqual([]);
    }
    expect(wire).not.toHaveBeenCalled();
  });

  it("the month turns between the look at the limits and the reservation: decided once more, or not run", async () => {
    turn.start = new Date(Date.UTC(new Date().getUTCFullYear(), new Date().getUTCMonth() - 1, 1));
    const t = await work(await account());
    const { id, go } = await t.approved();
    turn.times = 2;
    expect(await go()).toMatchObject({ status: "FAILED", paidRefused: true });
    expect(await t.rows("tool.spend")).toEqual([]);
    expect((await db.approval.findUniqueOrThrow({ where: { id } })).consumedAt).toBeNull();
    turn.times = 1;
    expect(await go()).toMatchObject({ status: "COMPLETED" });
    expect(await t.rows("tool.spend")).toHaveLength(1);
    expect(wire).toHaveBeenCalledTimes(1);
  });

  it("a reservation counts in its own month and for the whole life of its run", async () => {
    const t = await work(await account());
    const { go } = await t.approved();
    wire.mockResolvedValue({ content: [] });
    await go();
    const now = new Date();
    const before = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1) - 1000);
    // The run is from last month, the call from this one.
    await db.run.update({ where: { id: t.runId }, data: { createdAt: before } });
    expect(await t.counted()).toEqual(all(CAP * M));
    // A call from last month beside it (spend rows are append-only, so it is written as it would stand): only the run and the job count it.
    await db.activityLog.create({ data: { tenantId: t.tenantId, actor: "system", action: "tool.spend", resource: "run", resourceId: t.runId, createdAt: before,
      details: { runId: t.runId, runStepId: t.runStepId, toolName: t.toolName, estimatedMicros: M, ceiling: true } } });
    expect(await t.counted()).toEqual({ ...all(CAP * M), run: (CAP + 1) * M, job: (CAP + 1) * M });
  });

  it("an account stopped after an overrun makes no paid call", async () => {
    const t = await work(await account());
    const { go } = await t.approved();
    await db.spendFence.upsert({ where: { tenantId: t.tenantId }, create: { tenantId: t.tenantId, halted: true }, update: { halted: true } });
    expect(await go()).toMatchObject({ status: "FAILED", paidRefused: true, error: expect.stringMatching(/stopped/) });
    expect(wire).not.toHaveBeenCalled();
    expect(await t.rows("tool.spend")).toEqual([]);
  });

  it.each([
    ["generate_image", { prompt: "x" }], ["generate_video", { prompt: "x" }], ["text_to_speech", { text: "x" }], ["web_research_deep", { query: "x" }],
  ])("%s stays closed under the cap, whatever the switches say", async (name, input) => {
    const t = await work(await account());
    expect(await t.call({}, input, name)).toMatchObject({ status: "FAILED", error: expect.stringMatching(/not available yet/) });
    expect(await t.cards()).toEqual([]);
    expect(await t.rows("tool.spend")).toEqual([]);
    expect(model).not.toHaveBeenCalled();
  });

  it("the advice beside a waiting card reads the same limits", async () => {
    vi.stubEnv("PENDING_ADVISORY_READ", "true");
    const on = await account(CAP + 1);
    const t = await work(on);
    await db.pipeline.updateMany({ where: { companyId: t.companyId }, data: { steps: [{ name: "Read", agentRole: "research", order: 0 }] } });
    const card = (await t.call()).approvalId!;
    const { readPendingAdvice } = await import("../../modules/approval/pending-advisory");
    const advice = () => runWithTenant(t.tenantId, () => readPendingAdvice({ tenantId: t.tenantId, userId: on.accountId }, card));
    expect(await advice()).toMatchObject({ restriction: "require-approval", refusedBy: [] });
    // Another run of the company spends meanwhile: the call would be refused now, and the advice says so.
    await db.run.update({ where: { id: await seedRun(db, on.seed, "COMPLETED") }, data: { costUsd: 2 } });
    expect(await advice()).toMatchObject({ refusedBy: ["monthly_limit"] });
  });
});
