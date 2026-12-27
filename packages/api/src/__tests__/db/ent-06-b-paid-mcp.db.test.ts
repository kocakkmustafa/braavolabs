/**
 * ENT-06 b (BRA-489): a priced MCP connector tool on the pinned path (MCP_RUN_AUTHORITY + MCP_SPEND_PARITY). Real Postgres, the
 * real pin, approval gate, reservation, replay and dispatch; provider identity and the MCP transport are fakes (nothing leaves).
 * Runs as the schema owner and as aicos_app.
 *
 *   M1  card (scoped to the step and the authorization) → approve → exactly one call → spend row settled from the reported cost
 *   M2  refused before a card: no budget share, budget below the estimate, not sequential, parity off, provider spend cap
 *   M3  a price change after the approval never runs the call; a lost connection is recorded as unknown and never repeated
 */
import { randomUUID } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant, type Seed, decider } from "./db-harness";

bindEnvToTestDb();
const subject = "a".repeat(64);
vi.mock("../../modules/marketplace/github-subject", async original => ({
  ...await original<typeof import("../../modules/marketplace/github-subject")>(), githubSubject: vi.fn(async () => subject),
}));
const wire = vi.hoisted(() => vi.fn());
vi.mock("../../lib/mcp", async original => ({ ...await original<typeof import("../../lib/mcp")>(), callTool: wire }));
const TIERS = vi.hoisted(() => ({ paid: true }));
vi.mock("../../modules/agent/tool-policy-config", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../modules/agent/tool-policy-config")>();
  // the real table has paid:false on every plan (a founder decision): open here, one test uses the real one
  const tiers = new Proxy(actual.TOOL_TIERS_BY_PLAN as object, {
    get: (t, k) => (TIERS.paid && (k === "INDIVIDUAL" || k === "TEAM") ? { ...((t as Record<string, object>)[k as string]), paid: true } : (t as Record<string, unknown>)[k as string]),
  });
  return { ...actual, TOOL_TIERS_BY_PLAN: tiers };
});
vi.mock("../../services/push", () => ({ notifyTenantUsers: vi.fn(async () => undefined) }));

const CAP = 4;
const FLAGS = { MCP_RUN_AUTHORITY: "true", MCP_SPEND_PARITY: "true", EXACT_ACTION_APPROVAL: "true", PROVIDER_SPEND_CAP: "false", CONNECTOR_SPEND_TABLE: "false" };

describe.skipIf(!hasTestDb)("ENT-06 b paid tools on the pinned MCP path", () => {
  let db: PrismaClient;
  const tenants: string[] = [];
  const slugs: string[] = [];
  let runWithTenant: typeof import("../../lib/tenant-context").runWithTenant;
  let executeToolRaw: typeof import("../../modules/agent/tool-executor").executeTool;

  beforeAll(async () => {
    db = makeClient();
    ({ runWithTenant } = await import("../../lib/tenant-context"));
    ({ executeTool: executeToolRaw } = await import("../../modules/agent/tool-executor"));
  });
  afterAll(async () => {
    await dropTenants(db, tenants);
    await db.connector.deleteMany({ where: { slug: { in: slugs } } });
    await db.$disconnect();
  });
  beforeEach(() => {
    for (const [k, v] of Object.entries(FLAGS)) vi.stubEnv(k, v);
    wire.mockReset().mockResolvedValue({ content: [{ type: "text", text: "done" }], meta: { costUsd: 1.25 } });
  });
  afterEach(() => vi.unstubAllEnvs());

  /** A manual run with one authorized binding on a priced install, and its running step. */
  async function setup(budgetUsd: number | null = 10, role: "ADMIN" | "MEMBER" = "ADMIN") {
    const seed: Seed = await seedTenant(db, "ent06b-pin");
    const { tenantId, companyId, pipelineId } = seed;
    tenants.push(tenantId);
    const accountId = randomUUID();
    await db.user.create({ data: { id: accountId, tenantId, role, email: accountId + "@example.invalid" } });
    await db.companyMember.create({ data: { tenantId, companyId, userId: accountId, role: "OWNER" } });
    const slug = "ent06b-" + randomUUID().slice(0, 8);
    slugs.push(slug);
    const toolName = `mcp_${slug}_read`;
    const agent = await db.agent.create({ data: { companyId, name: "Agent", role: "research", systemPrompt: "t", tools: [toolName] } });
    const connector = await db.connector.create({ data: { slug, vendor: "test", description: "Test", name: "Demo", visibility: "PUBLIC", isApproved: true,
      authMethod: "API_KEY", mcpServerUrl: "https://api.githubcopilot.com/mcp/" } });
    const { encrypt } = await import("../../lib/encryption");
    const install = await db.tenantConnector.create({ data: { tenantId, connectorId: connector.id, spendCapUsd: CAP, scopes: ["read"],
      encryptedCredentials: encrypt(JSON.stringify({ apiKey: "synthetic-only" }), tenantId + "|tenant_connector|" + connector.id),
      audience: "https://api.githubcopilot.com", cachedToolsManifest: [{ name: "read", description: "Read data" }] } });
    const target = { tenantId, accountId, companyId, agentId: agent.id, installationId: install.id, toolName };
    const { observeMcpTarget } = await import("../../modules/marketplace/tool-authority");
    // the operator issues while the tool is still unpriced (parity off)
    if (role === "MEMBER") vi.stubEnv("MCP_SPEND_PARITY", "false");
    const sourceRevision = await db.$transaction(tx => observeMcpTarget(tx, target), { isolationLevel: "RepeatableRead" });
    vi.stubEnv("MCP_SPEND_PARITY", "true");
    const at = new Date(), expiresAt = new Date(Date.now() + 60_000);
    const shared = { tenantId, accountId, agentId: agent.id, installationId: install.id, toolName, providerAccountRef: subject, sourceRevision,
      baseline: "require-approval", restriction: "require-approval", grantRef: "CHG-100", expiresAt };
    const binding = await db.mcpBinding.create({ data: { ...shared, grantedBy: "operator.alpha", grantedAt: at } });
    await db.mcpIssuerOperator.create({ data: { tenantId, id: "operator.alpha", provisionedBy: "dba.one" } });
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
    const bindRaw = async () => {
      const { listConnectorToolsForTenant } = await import("../../modules/marketplace/dynamic-tools");
      const { bindRunTools } = await import("../../modules/marketplace/tool-authority");
      return bindRunTools(scope, agent.id, await listConnectorToolsForTenant(tenantId));
    };
    const bind = () => inTenant(bindRaw);
    const spend = async () => {
      const { createPaidSpend, loadSpendBudget } = await import("../../modules/approval/paid-spend");
      const row = await db.run.findUniqueOrThrow({ where: { id: run.id }, select: { budgetUsd: true, jobBudget: true, costUsd: true } });
      const share = await inTenant(() => loadSpendBudget(db as never, { tenantId, runId: run.id, currentStep: step, run: row, priorCostUsd: 0 }));
      return createPaidSpend({ ...share, loopLlmMicros: () => 0, onCharge: () => {} });
    };
    const [tool] = await bind();
    const call = async (over: object = {}, input: unknown = { q: "one" }) => {
      const context = { ...scope, sequential: true as const, extraTools: new Map([[toolName, tool]]), spend: await spend(), ...over };
      return inTenant(() => executeToolRaw(toolName, input, context as Parameters<typeof executeToolRaw>[2]));
    };
    const approve = async (id: string) => {
      await db.approval.update({ where: { id }, data: { status: "APPROVED", decidedBy: await decider(db, seed), decidedAt: new Date() } });
      await db.run.update({ where: { id: run.id }, data: { status: "RUNNING" } });
    };
    const rows = (action: string) => db.activityLog.findMany({ where: { tenantId, resourceId: run.id, action } });
    return { ...scope, tool, toolName, install, startedAt, bind, bindRaw, call, approve, rows, spend, inTenant, cards: () => db.approval.findMany({ where: { runId: run.id } }) };
  }

  it("M1 one scoped card, one call after approval, settled from the reported cost", async () => {
    const t = await setup();
    expect(t.tool.meta).toMatchObject({ paidBy: "tenant", moneyTouching: true, requiresApproval: true });
    // whichever parks the run first, the other one may find it parked: never two cards
    const asked = await Promise.all([t.call(), t.call()]);
    expect(asked.map(a => a.status)).toContain("PENDING_APPROVAL");
    const [card, ...more] = await t.cards();
    expect(more).toEqual([]);
    expect(card).toMatchObject({ type: "SPEND", status: "PENDING", metadata: { toolName: t.toolName, moneyTouching: true, mcpAskScope: expect.stringContaining(t.runStepId) } });
    expect(Number(card.amountUsd)).toBe(CAP);
    // a pending card is found again by its scoped digest
    await db.run.update({ where: { id: t.runId }, data: { status: "RUNNING" } });
    expect(await t.call()).toMatchObject({ status: "PENDING_APPROVAL", approvalId: card.id });
    expect(await t.rows("tool.spend")).toEqual([]);
    await t.approve(card.id);
    // a new request never picks the approval up
    const again = await t.call();
    expect(again.status).toBe("PENDING_APPROVAL");
    expect(again.approvalId).not.toBe(card.id);
    await db.run.update({ where: { id: t.runId }, data: { status: "RUNNING" } });
    const replay = { replayApproved: true, replayApprovalId: card.id };
    expect(await t.call(replay, { q: "changed" })).toMatchObject({ status: "FAILED", replayRefused: true });
    expect(wire).not.toHaveBeenCalled();
    const results = await Promise.all([t.call(replay), t.call(replay)]);
    expect(results.map(r => r.status).sort()).toEqual(["COMPLETED", "FAILED"]);
    expect(wire).toHaveBeenCalledTimes(1);
    expect(wire).toHaveBeenCalledWith("https://api.githubcopilot.com/mcp/", "API_KEY", { apiKey: "synthetic-only" }, "read", { q: "one" }, true);
    const [reserved, ...others] = await t.rows("tool.spend");
    expect(others).toEqual([]);
    expect(reserved.details).toMatchObject({ estimatedMicros: CAP * 1_000_000, toolName: t.toolName, runStepId: t.runStepId });
    expect((await t.rows("tool.spend.result")).map(r => r.details)).toEqual([expect.objectContaining({ outcome: "completed" })]);
    expect((await t.rows("tool.spend.adjust")).map(r => r.details)).toEqual([expect.objectContaining({ actualMicros: 1_250_000 })]);
    expect(Number((await db.tenantConnector.findUniqueOrThrow({ where: { id: t.install.id } })).spendUsd)).toBe(1.25);
    expect((await db.toolCall.findMany({ where: { runStepId: t.runStepId, status: "COMPLETED" } }))).toHaveLength(1);
    // with the table writer off the recorded cost moves the install row, so the binding must be issued again
    expect(await t.bind()).toEqual([]);
  });

  it("M1 with the cost in its own table (ENT-06 d) the binding outlives a paid call, also in a worker, until the cap is reached", async () => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", "true");
    const { runWithoutTenant } = await import("../../lib/tenant-context");
    const t = await setup(100);
    for (const [i, cost] of [1.25, 2.75].entries()) {
      wire.mockResolvedValue({ content: [], meta: { costUsd: cost } });
      const card = await t.call({}, { q: i });
      await t.approve(card.approvalId!);
      expect((await t.call({ replayApproved: true, replayApprovalId: card.approvalId }, { q: i })).status).toBe("COMPLETED");
      // 1.25 of 4 spent: still bound; 4 of 4: not any more
      expect(await t.bind()).toHaveLength(i === 0 ? 1 : 0);
      expect(await runWithoutTenant("worker:test", t.bindRaw)).toHaveLength(i === 0 ? 1 : 0);
    }
    expect(wire).toHaveBeenCalledTimes(2);
    expect((await db.tenantConnectorSpend.findUniqueOrThrow({ where: { installationId: t.install.id } })).spendUsd.toString()).toBe("4");
  });

  it("M2 refused without a card: no share, no budget, too small, not sequential, hierarchical", async () => {
    const t = await setup();
    for (const over of [{ spend: undefined }, { sequential: undefined }, { hierarchical: "worker" }]) {
      expect(await t.call(over)).toMatchObject({ status: "FAILED", error: expect.stringMatching(/MCP policy denied/) });
    }
    const small = await setup(3);
    expect(await small.call()).toMatchObject({ status: "FAILED", paidRefused: true, error: expect.stringMatching(/budget/) });
    const none = await setup(null);
    expect(await none.call()).toMatchObject({ status: "FAILED", paidRefused: true, error: expect.stringMatching(/no budget is defined/) });
    for (const x of [t, small, none]) {
      expect(await x.cards()).toEqual([]);
      expect(await x.rows("tool.spend")).toEqual([]);
    }
    expect(wire).not.toHaveBeenCalled();
  });

  it("M2 a tool bound as paid stops when a flag it needs changes; without the governed path it is not offered", async () => {
    const t = await setup();
    const card = await t.call();
    await t.approve(card.approvalId!);
    const replay = { replayApproved: true, replayApprovalId: card.approvalId };
    for (const [flag, value] of [["MCP_SPEND_PARITY", "false"], ["PROVIDER_SPEND_CAP", "true"], ["EXACT_ACTION_APPROVAL", "false"]]) {
      vi.stubEnv(flag, value);
      expect(await t.call(replay), flag).toMatchObject({ status: "FAILED" });
      expect((await t.bind()).filter(b => b.meta?.estimateCostUsd), flag).toEqual([]);
      if (flag !== "MCP_SPEND_PARITY") expect(await t.bind(), flag).toEqual([]);
      vi.stubEnv(flag, FLAGS[flag as keyof typeof FLAGS]);
    }
    expect((await db.approval.findUniqueOrThrow({ where: { id: card.approvalId! } })).consumedAt).toBeNull();
    expect(wire).not.toHaveBeenCalled();
    expect(await t.call(replay)).toMatchObject({ status: "COMPLETED" });
    expect(wire).toHaveBeenCalledTimes(1);
  });

  it("M2 a priced tool keeps the role bar of a money-touching tool at run time", async () => {
    const t = await setup(10, "MEMBER");
    expect(t.tool).toBeUndefined();
    vi.stubEnv("MCP_SPEND_PARITY", "false");
    expect(await t.bind()).toHaveLength(1);
  });

  it.each(["false", "true"])("M3 table writer %s: a reported cost makes the other approved card unusable, without a call or a spend", async (flag) => {
    vi.stubEnv("CONNECTOR_SPEND_TABLE", flag);
    const t = await setup(20);
    const cards: string[] = [];
    for (const q of ["one", "two"]) {
      cards.push((await t.call({}, { q })).approvalId!);
      await t.approve(cards.at(-1)!);
    }
    expect(await t.call({ replayApproved: true, replayApprovalId: cards[0] }, { q: "one" })).toMatchObject({ status: "COMPLETED" });
    expect(await t.call({ replayApproved: true, replayApprovalId: cards[1] }, { q: "two" })).toMatchObject({ status: "FAILED", replayRefused: true });
    expect(wire).toHaveBeenCalledTimes(1);
    expect(await t.rows("tool.spend")).toHaveLength(1);
    // with the cost in its own table the binding lives on: a new card asks for what is left
    if (flag === "true") {
      const again = await t.call({}, { q: "two" });
      expect(again.status, again.error).toBe("PENDING_APPROVAL");
      expect(Number((await db.approval.findUniqueOrThrow({ where: { id: again.approvalId! } })).amountUsd)).toBe(CAP - 1.25);
    }
  });

  it("M4 the reviewer's advice reads a pinned paid card with its budget (ENT-06 e)", async () => {
    vi.stubEnv("PENDING_ADVISORY_READ", "true");
    const t = await setup();
    await db.pipeline.updateMany({ where: { companyId: t.companyId }, data: { steps: [{ name: "Read", agentRole: "research", order: 0 }] } });
    const card = (await t.call()).approvalId!;
    const { readPendingAdvice } = await import("../../modules/approval/pending-advisory");
    const { ownerUserId } = await db.run.findUniqueOrThrow({ where: { id: t.runId } });
    const advice = () => t.inTenant(() => readPendingAdvice({ tenantId: t.tenantId, userId: ownerUserId! }, card));
    expect(await advice()).toMatchObject({ authority: "none", restriction: "require-approval", refusedBy: [], unchecked: ["agent_tool_list", "run_stops", "connector_limits"], budget: { state: "within", estimateMicros: String(CAP * 1_000_000) } });
    // with exact approval off the executor refuses this card's call, and the advice says so
    vi.stubEnv("EXACT_ACTION_APPROVAL", "false");
    expect(await advice()).toMatchObject({ restriction: "deny", refusedBy: ["policy", "paid_calls_off"] });
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    await db.run.update({ where: { id: t.runId }, data: { budgetUsd: 3 } });
    expect(await advice()).toMatchObject({ restriction: "deny", budget: { state: "over" } });
  });

  it("M4 a parallel step that asks for the same priced connector call while the run waits never gets the other step's card (ONY-07)", async () => {
    const t = await setup(50);
    const first = await t.call();
    expect(first.status).toBe("PENDING_APPROVAL");
    expect((await db.run.findUniqueOrThrow({ where: { id: t.runId } })).status).toBe("WAITING_APPROVAL");
    const { agentId } = await db.runStep.findUniqueOrThrow({ where: { id: t.runStepId } });
    const step = await db.runStep.create({ data: { startedAt: t.startedAt, runId: t.runId, agentId, status: "RUNNING", name: "Read 2", stepIndex: 1, reasoning: "synthetic" } });
    const scope = { runStepId: step.id };
    const { bindRunTools } = await import("../../modules/marketplace/tool-authority");
    const { listConnectorToolsForTenant } = await import("../../modules/marketplace/dynamic-tools");
    // the step took its tools while the run was still running, then the first card parked the run
    await db.run.update({ where: { id: t.runId }, data: { status: "RUNNING" } });
    const [tool] = await t.inTenant(async () => bindRunTools({ tenantId: t.tenantId, companyId: t.companyId, claimMs: t.startedAt.getTime(), runId: t.runId, ...scope }, agentId!, await listConnectorToolsForTenant(t.tenantId)));
    const over = { ...scope, extraTools: new Map([[t.toolName, tool]]) };
    expect(tool).toBeTruthy();
    await db.run.update({ where: { id: t.runId }, data: { status: "WAITING_APPROVAL" } });
    // the run's authority is only valid while the run is RUNNING: refused, and never handed the other step's card
    expect(await t.call(over)).toMatchObject({ status: "FAILED", error: expect.stringContaining("the run was waiting for a person, so this connector tool was not called") });
    expect((await t.cards()).map(c => c.id)).toEqual([first.approvalId]);
    expect(wire).not.toHaveBeenCalled();
  });

  it("M3 a price changed after the approval never runs the call and spends nothing", async () => {
    const t = await setup();
    const card = await t.call();
    await t.approve(card.approvalId!);
    await db.tenantConnector.update({ where: { id: t.install.id }, data: { spendCapUsd: 9 } });
    expect(await t.call({ replayApproved: true, replayApprovalId: card.approvalId })).toMatchObject({ status: "FAILED", replayRefused: true });
    expect(wire).not.toHaveBeenCalled();
    expect(await t.rows("tool.spend")).toEqual([]);
    expect((await db.approval.findUniqueOrThrow({ where: { id: card.approvalId! } })).consumedAt).toBeNull();
  });

  it("M3 a lost connection after the send is unknown, keeps the estimate counted and is never repeated", async () => {
    const { AppError } = await import("../../middleware/error");
    const { interrupted } = await import("../../lib/mcp-recovery");
    const { runApprovedPausedCalls } = await import("../../modules/pipeline/approved-calls");
    const { approvalPauseText } = await import("../../modules/agent/approval-pause");
    const t = await setup();
    const approvalId = (await t.call()).approvalId!;
    await t.approve(approvalId);
    wire.mockRejectedValueOnce(new AppError(502, interrupted));
    const resume = async () => runApprovedPausedCalls({ tenantId: t.tenantId, companyId: t.companyId, runId: t.runId, runStepId: t.runStepId,
      claimStartedAt: t.startedAt, approvalIds: [approvalId], allowedToolNames: [t.toolName], extraTools: new Map([[t.toolName, t.tool]]), spend: await t.spend(),
      messages: [{ role: "tool", toolCallId: "one", content: JSON.stringify({ error: approvalPauseText(approvalId) }) }] });
    expect((await t.inTenant(resume)).outcomes[0]).toMatchObject({ state: "UNKNOWN", mayHaveRun: true });
    expect((await t.inTenant(resume)).outcomes[0]).toMatchObject({ mayHaveRun: true });
    expect(wire).toHaveBeenCalledTimes(1);
    expect((await t.rows("tool.spend.result")).map(r => r.details)).toEqual([expect.objectContaining({ outcome: "unknown" })]);
    expect(await t.rows("tool.spend.adjust")).toEqual([]);
  });
});
