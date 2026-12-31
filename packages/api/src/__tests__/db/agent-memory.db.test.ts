/** SOH-06/SOH-07: what a step gets of a company's memory, what a use changes, and what a client may show (memory/agent-memory.md). */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { bindEnvToTestDb, dropTenants, hasTestDb, makeClient, seedTenant } from "./db-harness";
import { runWithTenant, runWithoutTenant } from "../../lib/tenant-context";

bindEnvToTestDb();
const loop = vi.hoisted(() => vi.fn());
vi.mock("../../modules/agent/claude", async importOriginal => ({
  ...await importOriginal<typeof import("../../modules/agent/claude")>(), runAgentLoop: (...a: unknown[]) => loop(...a) }));
const SWITCHES = ["MEMORY_IN_PROMPT", "MEMORY_CAPTURE_ASK", "MEMORY_CONSENT", "MEMORY_SAVED_READ", "MEMORY_SAVED_EDIT", "MEMORY_EDIT_RECOVERY"];

describe.skipIf(!hasTestDb || !process.env.TEST_REDIS_URL)("agent memory", () => {
  let db: ReturnType<typeof makeClient>;
  let own: Awaited<ReturnType<typeof seedTenant>>;
  let foreign: Awaited<ReturnType<typeof seedTenant>>;
  let siblingId: string;
  let userId: string;
  let agentId: string;
  let scope: { tenantId: string; companyId: string; runId: string; runStepId: string };
  let memory: typeof import("../../modules/memory/prompt-memory");
  let options: typeof import("../../modules/memory/options");
  let tools: typeof import("../../modules/agent/tool-executor");
  let edits: typeof import("../../modules/memory/edit");
  let consents: typeof import("../../modules/memory/consent");
  let actors: typeof import("../../modules/marketplace/run-actor");
  let closing: (() => Promise<unknown>)[] = [];

  beforeAll(async () => {
    process.env.REDIS_URL = process.env.TEST_REDIS_URL;
    memory = await import("../../modules/memory/prompt-memory");
    options = await import("../../modules/memory/options");
    tools = await import("../../modules/agent/tool-executor");
    edits = await import("../../modules/memory/edit");
    consents = await import("../../modules/memory/consent");
    actors = await import("../../modules/marketplace/run-actor");
    const { prisma } = await import("../../lib/db");
    const { redis } = await import("../../lib/redis");
    closing = [async () => prisma.$disconnect(), async () => redis.disconnect()];
  }, 60_000);

  const item = (content: string, more: object = {}) =>
    db.memoryItem.create({ data: { companyId: own.companyId, type: "SEMANTIC", status: "APPROVED", content, ...more } });
  const read = (id: string) => db.memoryItem.findUniqueOrThrow({ where: { id } });
  const worker = <T>(work: () => Promise<T>) => runWithoutTenant("worker:pipeline-runs", work);
  const note = (over: Partial<typeof scope> = {}) => worker(() => memory.savedMemoryNote({ ...scope, ...over }));
  const manualRun = async () => (await db.$transaction(async tx => {
    await actors.markManualMcpStart(tx, userId);
    return tx.run.create({ data: { tenantId: own.tenantId, pipelineId: own.pipelineId, workspaceId: own.companyId, ownerUserId: userId, status: "PENDING" } });
  })).id;
  const addStep = async (runId: string, stepIndex: number) => (await db.runStep.create({
    data: { runId, agentId, status: "RUNNING", stepIndex, name: "write", reasoning: "test" } })).id;

  beforeEach(async () => {
    db ??= makeClient();
    own = await seedTenant(db, "memory");
    foreign = await seedTenant(db, "foreign");
    siblingId = (await db.company.create({ data: { tenantId: own.tenantId, name: "Sibling", slug: randomUUID() } })).id;
    userId = randomUUID();
    await db.user.create({ data: { id: userId, tenantId: own.tenantId, role: "ADMIN", email: `${userId}@example.invalid` } });
    await db.companyMember.createMany({ data: [own.companyId, siblingId].map(companyId => ({ tenantId: own.tenantId, companyId, userId, role: "OWNER" as const })) });
    agentId = (await db.agent.create({ data: { companyId: own.companyId, name: "Ada", role: "writer", systemPrompt: "test", tools: ["recall_memory", "store_memory"] } })).id;
    await db.pipeline.update({ where: { id: own.pipelineId }, data: { steps: [{ name: "write", agentRole: "writer", order: 0 }] } });
    const runId = await manualRun();
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    scope = { tenantId: own.tenantId, companyId: own.companyId, runId, runStepId: await addStep(runId, 0) };
    for (const name of SWITCHES) vi.stubEnv(name, "true");
  }, 30_000);
  afterEach(async () => {
    vi.unstubAllEnvs();
    await dropTenants(db, [own.tenantId, foreign.tenantId]);
  });
  afterAll(async () => { await db?.$disconnect(); for (const close of closing) await close(); });

  describe("in the prompt of a step", () => {
    it("gives only the approved items of the step's own company, fenced, and writes down which", async () => {
      const saved = await item("We write short sentences.");
      await item("CANDIDATE TEXT", { status: "CANDIDATE" });
      await item("RETIRED TEXT", { status: "DEPRECATED" });
      await item("SIBLING TEXT", { companyId: siblingId });
      await item("FOREIGN TEXT", { companyId: foreign.companyId });
      const text = await note();
      expect(text).toContain("We write short sentences.");
      expect(text).toMatch(/^Saved memory of this company \(foreign data/);
      expect(text).toMatch(/<<<FOREIGN_DATA [0-9a-f]{12}[\s\S]*FOREIGN_DATA [0-9a-f]{12}>>>$/);
      expect(text).not.toMatch(/CANDIDATE TEXT|RETIRED TEXT|SIBLING TEXT|FOREIGN TEXT/);
      expect(await read(saved.id)).toEqual({ ...saved, useCount: 1, lastUsedAt: expect.any(Date) });
      const logs = await db.activityLog.findMany({ where: { tenantId: own.tenantId, action: "memory.used" } });
      expect(logs).toMatchObject([{ actor: "system", resource: "run", resourceId: scope.runId, details: { stepId: scope.runStepId, memoryIds: [saved.id] } }]);
      expect(JSON.stringify(logs)).not.toContain("short sentences");
    });

    it("gives nothing for another company, another tenant or a step of another run", async () => {
      await item("OWN");
      await item("SIBLING", { companyId: siblingId });
      await item("FOREIGN", { companyId: foreign.companyId });
      const other = await manualRun();
      for (const over of [{ companyId: siblingId }, { companyId: foreign.companyId }, { companyId: foreign.companyId, tenantId: foreign.tenantId },
        { tenantId: foreign.tenantId }, { runId: other }, { runStepId: randomUUID() }]) expect(await note(over)).toBe("");
      expect(await db.memoryItem.count({ where: { useCount: { gt: 0 } , companyId: { in: [own.companyId, siblingId, foreign.companyId] } } })).toBe(0);
    });

    it.each([
      ["the switch is off", async () => { vi.stubEnv("MEMORY_IN_PROMPT", "false"); }],
      ["the agent does not list the tool", async () => { await db.agent.update({ where: { id: agentId }, data: { tools: ["store_memory"] } }); }],
      ["the member left the company", async () => { await db.companyMember.deleteMany({ where: { companyId: own.companyId, userId } }); }],
      ["the step is over", async () => { await db.runStep.update({ where: { id: scope.runStepId }, data: { status: "COMPLETED" } }); }],
      ["nobody started the run", async () => {
        const run = await db.run.create({ data: { tenantId: own.tenantId, pipelineId: own.pipelineId, workspaceId: own.companyId, status: "RUNNING", trigger: "schedule" } });
        scope = { ...scope, runId: run.id, runStepId: await addStep(run.id, 0) };
      }],
    ])("gives nothing when %s", async (_name, change) => {
      await item("OWN");
      expect(await note()).toContain("OWN");
      await change();
      expect(await note()).toBe("");
    });

    it("keeps to ten items and 6,000 characters and never cuts an item", async () => {
      await db.memoryItem.createMany({ data: Array.from({ length: 12 }, (_, n) => ({
        companyId: own.companyId, type: "SEMANTIC" as const, status: "APPROVED" as const, content: `fact ${n}.`, createdAt: new Date(2026, 0, n + 1) })) });
      const text = await note();
      expect(text.match(/fact \d+\./g)).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map(n => `fact ${n}.`));
      // The two that never had a turn come first now.
      expect((await note()).match(/fact \d+\./g)!.slice(0, 2)).toEqual(["fact 1.", "fact 0."]);
      await db.memoryItem.deleteMany({ where: { companyId: own.companyId } });
      const long = await item("L".repeat(6_001));
      await item("fits");
      expect(await note()).toContain("fits");
      expect(await note()).not.toContain("LLL");
      expect((await read(long.id)).useCount).toBe(0);
    });
  });

  it("reaches the model when a step starts, and is not said again when the step goes on", async () => {
    await item("We write short sentences.");
    vi.stubEnv("EXACT_ACTION_APPROVAL", "true");
    const { executeStep } = await import("../../modules/pipeline/executor");
    const { ApprovalPauseInterrupt } = await import("../../modules/agent/claude");
    const runId = await manualRun();
    await db.run.update({ where: { id: runId }, data: { status: "RUNNING" } });
    const step = () => worker(() => executeStep(runId, { name: "write", agentRole: "writer", order: 0 }, 0, {}));
    const approval = await db.approval.create({ data: { runId, type: "SPEND", status: "APPROVED", description: "gate", tenantId: own.tenantId, metadata: { toolName: "paid_x", input: {} } } });
    type Params = { userMessage: string; resumeMessages?: { content?: string }[]; govContext: { runStepId: string } };
    loop.mockReset().mockImplementationOnce(async (p: Params) => {
      await db.runStep.update({ where: { id: p.govContext.runStepId }, data: { transcript: {
        messages: [{ role: "user", content: p.userMessage }, { role: "assistant", content: "waiting" }], turn: 1, toolUseMode: "native", costSoFarUsd: 0, systemPromptHash: "h", truncated: false } } });
      throw new ApprovalPauseInterrupt(runId, [approval.id], 0);
    }).mockResolvedValueOnce({ finalContent: "ok", turns: [], totalInputTokens: 1, totalOutputTokens: 1, totalCostUsd: 0, totalToolCalls: 0 });
    expect((await step()).status).toBe("INTERRUPTED");
    expect((await step()).status).toBe("COMPLETED");
    const [first, second] = loop.mock.calls.map(call => call[0] as Params);
    expect(first!.userMessage).toMatch(/Provide your final output[\s\S]*\n\nSaved memory of this company[\s\S]*We write short sentences\./);
    expect(second!.resumeMessages![0]!.content).toBe(first!.userMessage);
    expect(second!.userMessage).not.toContain("Saved memory");
    expect(await db.activityLog.count({ where: { tenantId: own.tenantId, action: "memory.used" } })).toBe(1);
  });

  it("a use leaves an open correction open: it can still be approved", async () => {
    const saved = await item("Our colour is blue.");
    const actor = { tenantId: own.tenantId, userId };
    const as = <T>(work: () => Promise<T>) => runWithTenant(own.tenantId, work);
    const proposal = await as(() => edits.editMemory(actor, saved.id, { version: "memory-edit.v1", action: "PROPOSE", confirmed: true,
      companyId: own.companyId, content: "Our colour is green.", updatedAt: saved.updatedAt.toISOString() }));
    // Both ways to use it: with the step, and by a search that finds the item and its correction.
    expect(await note()).toContain("blue");
    const found = await worker(() => tools.executeTool("recall_memory", { companyId: own.companyId, query: "Our colour" }, { ...scope, autonomy: "AUTONOMOUS" }));
    expect((found.output as { results: { id: string }[] }).results.map(r => r.id).sort()).toEqual([saved.id, proposal.candidateId].sort());
    expect(await read(saved.id)).toMatchObject({ useCount: 2, updatedAt: saved.updatedAt });
    expect(await read(proposal.candidateId)).toMatchObject({ useCount: 1 });
    // The same correction was used in a second company of the tenant too (rule 4).
    await db.runStep.update({ where: { id: scope.runStepId }, data: { status: "COMPLETED" } });
    await db.run.update({ where: { id: scope.runId }, data: { status: "COMPLETED" } });
    const twin = await item("Our colour is green.", { companyId: siblingId, status: "CANDIDATE" });
    const pipeline = await db.pipeline.create({ data: { companyId: siblingId, name: "Recall", steps: [] } });
    const run = await db.run.create({ data: { pipelineId: pipeline.id, status: "COMPLETED" } });
    const step = await db.runStep.create({ data: { runId: run.id, name: "recall", stepIndex: 0, reasoning: "test", status: "COMPLETED" } });
    await db.toolCall.create({ data: { runStepId: step.id, toolName: "recall_memory", input: { companyId: siblingId }, status: "COMPLETED",
      output: { results: [{ id: twin.id, content: twin.content, type: twin.type }] } } });
    const preview = await as(() => consents.memoryConsent(actor, proposal.candidateId, { companyId: own.companyId, action: "PREVIEW" })) as { version: string; review: string; expiresAtMs: number };
    await as(() => consents.memoryConsent(actor, proposal.candidateId, { companyId: own.companyId, action: "APPROVE", confirmed: true,
      version: preview.version, review: preview.review, expiresAtMs: preview.expiresAtMs }));
    expect((await read(saved.id)).status).toBe("DEPRECATED");
    expect((await read(proposal.candidateId)).status).toBe("APPROVED");
  });

  describe("what a client may show", () => {
    const ask = (query: object = {}, actor = { tenantId: own.tenantId, userId }) =>
      runWithTenant(own.tenantId, () => options.memoryOptions(actor, { companyId: own.companyId, ...query }));
    const off = { read: false, review: false, edit: false, capture: false, recovery: false, asks: [] };

    it("says for each switch what it opens, and nothing while all are off", async () => {
      expect(await ask()).toEqual({ version: "memory-options.v1", companyId: own.companyId, read: true, review: true, edit: true, capture: true, recovery: true, asks: [] });
      vi.stubEnv("MEMORY_CONSENT", "false");
      expect(await ask()).toMatchObject({ read: true, review: false, edit: false, recovery: false, capture: true });
      for (const name of SWITCHES) vi.stubEnv(name, "false");
      expect(await ask({ runId: scope.runId })).toMatchObject(off);
    });

    it("offers a member who is no owner only the reading, and somebody outside nothing", async () => {
      await db.companyMember.updateMany({ where: { companyId: own.companyId, userId }, data: { role: "MEMBER" } });
      expect(await ask({ runId: scope.runId })).toMatchObject({ read: true, review: true, edit: false, capture: false, recovery: false, asks: [] });
      await db.user.update({ where: { id: userId }, data: { role: "MEMBER" } });
      expect(await ask()).toMatchObject({ ...off, read: true });
      await db.companyMember.deleteMany({ where: { companyId: own.companyId, userId } });
      await expect(ask()).rejects.toMatchObject({ statusCode: 404 });
      await expect(ask({ companyId: foreign.companyId })).rejects.toMatchObject({ statusCode: 404 });
      await expect(ask({}, { tenantId: foreign.tenantId, userId })).rejects.toMatchObject({ statusCode: 404 });
    });

    it("names what the agents of a run could keep, for the one who started it, until it is over", async () => {
      const store = ["SEMANTIC", "EPISODIC", "PROCEDURAL"].map(type => ({ origin: "store_memory", type }));
      await db.agent.create({ data: { companyId: own.companyId, name: "Bo", role: "analyst", systemPrompt: "test", tools: ["generate_icp"] } });
      const asks = async () => (await ask({ runId: scope.runId })).asks;
      expect(await asks()).toEqual(store);
      await db.pipeline.update({ where: { id: own.pipelineId }, data: { pipelineType: "HIERARCHICAL" } });
      expect(await asks()).toEqual([...store, { origin: "generate_icp", type: "SEMANTIC" }]);
      const peer = randomUUID();
      await db.user.create({ data: { id: peer, tenantId: own.tenantId, role: "ADMIN", email: `${peer}@example.invalid` } });
      await db.companyMember.create({ data: { tenantId: own.tenantId, companyId: own.companyId, userId: peer, role: "OWNER" } });
      expect((await ask({ runId: scope.runId }, { tenantId: own.tenantId, userId: peer })).asks).toEqual([]);
      await db.run.update({ where: { id: scope.runId }, data: { status: "FAILED" } });
      expect(await asks()).toEqual([{ origin: "handoff", type: "EPISODIC" }]);
      await db.run.update({ where: { id: scope.runId }, data: { status: "COMPLETED" } });
      expect(await asks()).toEqual([]);
    });
  });
});
