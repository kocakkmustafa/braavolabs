/** SOH-06/SOH-07: what a step gets of a company's memory, what a use changes, and what a client may show (memory/agent-memory.md). */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sharedWithRole } from "@ai-company-os/memory";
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

    const facts = (text: string) => (text.match(/fact \d+\./g) ?? []).map(fact => Number(fact.match(/\d+/)![0]));
    it("gives ten items at most, and every item in its turn", async () => {
      await db.memoryItem.createMany({ data: Array.from({ length: 25 }, (_, n) => ({
        companyId: own.companyId, type: "SEMANTIC" as const, status: "APPROVED" as const, content: `fact ${n}.`, createdAt: new Date(2026, 0, n + 1) })) });
      const turns = [];
      for (let step = 0; step < 8; step++) turns.push(facts(await note()));
      expect(turns[0]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
      expect(new Set(turns.map(turn => turn.length))).toEqual(new Set([10]));
      // Three steps are enough for all 25 the first time; later nobody waits longer than three steps.
      expect(new Set(turns.slice(0, 3).flat()).size).toBe(25);
      for (let from = 1; from <= 4; from++) expect(new Set(turns.slice(from, from + 4).flat()).size).toBe(25);
    });

    it("never cuts an item: one that does not fit beside the others comes first in the next step, a long one alone", async () => {
      const text = { a: "A".repeat(5_900), b: "B".repeat(200), c: "C".repeat(memory.LONGEST) };
      let day = 1;
      for (const content of Object.values(text)) await item(content, { createdAt: new Date(2026, 0, day++) });
      const turns = [];
      for (let step = 0; step < 6; step++) {
        const said = await note();
        turns.push(Object.entries(text).filter(([, content]) => said.includes(content)).map(([name]) => name).join(""));
        expect(said.match(/([ABC])\1{9,}/g)!.length).toBe(turns.at(-1)!.length);
      }
      expect(turns).toEqual(["a", "b", "c", "a", "b", "c"]);
    });

    it("gives an item once, also when another step uses it for the first time at that moment", async () => {
      const [first, second] = [await item("fact 1."), await item("fact 2.", { lastUsedAt: new Date(2026, 0, 1) })];
      let reads = 0;
      const memoryItem = { findMany: async (query: Parameters<typeof db.memoryItem.findMany>[0]) => {
        const page = await db.memoryItem.findMany(query);
        if (reads++ === 0) await db.memoryItem.update({ where: { id: first.id }, data: { lastUsedAt: new Date() } });
        return page;
      } };
      const items = await memory.nextInTurn({ memoryItem } as never, { companyId: own.companyId, company: { tenantId: own.tenantId }, AND: sharedWithRole("writer") });
      expect(reads).toBe(2);
      expect(items.map(({ id }) => id)).toEqual([first.id, second.id]);
    });

    it("gives no item above the longest, and keeps no place for it", async () => {
      await db.memoryItem.createMany({ data: Array.from({ length: 12 }, (_, n) => ({
        companyId: own.companyId, type: "SEMANTIC" as const, status: "APPROVED" as const, content: "L".repeat(memory.LONGEST + 1), createdAt: new Date(2026, 0, n + 1) })) });
      expect(await note()).toBe("");
      await item("fact 1.");
      await item("fact 2.", { lastUsedAt: new Date(2026, 0, 1) });
      const text = await note();
      expect(facts(text)).toEqual([1, 2]);
      expect(text).not.toContain("LLL");
      expect(await db.memoryItem.count({ where: { companyId: own.companyId, useCount: 0 } })).toBe(12);
      // The screens say it at the same length.
      expect((await import("../../../../ui/lib/agent-memory/shape")).AGENT_LIMIT).toBe(memory.LONGEST);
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

  it("answers as the screens of the web expect: a yes, a new entry, a correction, its withdrawal and the way back", async () => {
    const ui = "../../../../ui/lib/agent-memory";
    const [reading, waiting, asking, open, capture] = await Promise.all([import(`${ui}/reader`), import(`${ui}/candidates`), import(`${ui}/capture`), import(`${ui}/options`), import("../../modules/memory/capture")]);
    const actor = { tenantId: own.tenantId, userId }, { companyId } = own;
    // What goes over the line, and nothing else.
    const as = async (work: () => Promise<unknown>) => JSON.parse(JSON.stringify(await runWithTenant(own.tenantId, work)));
    const page = (cursor: string | null) => ({ companyId, ...(cursor && { cursor }) });
    const show = { select: { id: true, type: true, content: true, updatedAt: true } } as const;
    const settled = <T extends { state: string }>(view: () => T) => vi.waitFor(() => { if (view().state === "loading" || (view() as any).editor?.stage === "busy") throw new Error("busy"); return view() as any; });
    const preview = (id: string) => as(() => consents.memoryConsent(actor, id, { companyId, action: "PREVIEW" }));
    const decide = (id: string, proof: object, action: string) => as(() => consents.memoryConsent(actor, id, { ...proof, companyId, action, confirmed: true }));

    expect(open.parseOptions(await as(() => options.memoryOptions(actor, { companyId, runId: scope.runId })), companyId)).toMatchObject({ edit: true, recovery: true, asks: [{}, {}, {}] });

    const port = { consent: (body: unknown) => as(() => capture.decideCapture(actor, body)), store: vi.fn((body: unknown) => as(() => capture.manualCapture(actor, body))) };
    const { signal } = new AbortController();
    const text = { companyId, type: "PROCEDURAL", content: " Answer\n  within a day. " };
    await expect(asking.writeMemory(port, text, false, signal)).rejects.toThrow();
    await expect(port.store({ ...text, captureRevision: randomUUID() })).rejects.toMatchObject({ statusCode: 403 });
    expect(await db.memoryItem.count({ where: { companyId } })).toBe(0);
    await asking.writeMemory(port, text, true, signal);
    const written = await db.memoryItem.findFirstOrThrow({ where: { companyId } });
    expect(written).toMatchObject({ content: text.content, type: "PROCEDURAL", status: "CANDIDATE" });
    const ask = { companyId, runId: scope.runId, ask: { origin: "store_memory", type: "SEMANTIC" } };
    const yes = await asking.answerConsent(port, ask, await asking.readConsent(port, ask, signal), true, signal);
    expect((await asking.answerConsent(port, ask, yes, false, signal)).state).toBe("REVOKE");

    let candidate: any = { state: "loading" };
    const review = waiting.candidateReview({ companyId, valid: () => true, publish: (next: unknown) => { candidate = next; },
      port: { page: (cursor: string | null) => as(() => consents.pendingCandidates(actor, page(cursor))), preview, decide } });
    await review.load();
    expect(candidate).toMatchObject({ state: "review", item: { id: written.id, content: text.content } });
    candidate.choose("APPROVE");
    candidate.confirm();
    expect(await settled(() => candidate)).toMatchObject({ state: "review", outcome: { failure: "useRequired" } });
    candidate.choose("REJECT");
    candidate.confirm();
    expect(await settled(() => candidate)).toEqual({ state: "empty", later: false, outcome: { done: "REJECT" } });

    const old = await item("Our colour is red.", { status: "DEPRECATED" });
    const saved = await item("Our colour is blue.");
    await db.memoryItem.update({ where: { id: saved.id }, data: { editParentId: old.id, editParentAt: old.updatedAt, editProposerId: userId, promotedAt: new Date(), updatedAt: saved.updatedAt } });
    let view: any = { state: "loading" };
    const reader = reading.savedReader(companyId, {
      list: () => as(() => db.memoryItem.findMany({ where: { companyId, status: "APPROVED" }, ...show })),
      detail: (id: string) => as(() => db.memoryItem.findFirst({ where: { companyId, id }, ...show })),
      edits: { preview, decide, edit: (id: string, body: unknown) => as(() => edits.editMemory(actor, id, body)),
        recovery: { pending: (cursor: string | null) => as(() => edits.pendingEdits(actor, page(cursor))), previous: (id: string) => as(() => edits.previousEdit(actor, id, { companyId })) } },
    }, () => true, (next: unknown) => { view = next; });
    const start = async () => { if (view.state !== "list") await reader.list(); await reader.open(view, saved.id); };
    const end = async (...presses: ((editor: any) => void)[]) => { for (const press of presses) { press(view.editor); await settled(() => view); } };
    const confirm = (editor: any) => editor.confirm();
    await start();
    await end(editor => editor.propose("Our colour is green."), confirm, editor => editor.withdraw(), confirm);
    expect(view).toMatchObject({ state: "list", rows: [{ id: saved.id }], outcome: { done: "UNDO" } });
    await start();
    await end(editor => editor.propose("Our colour is grey."), confirm);
    // A second one is refused with its reason; the first is found again and turned down.
    await reader.list();
    await start();
    await end(editor => editor.propose("Our colour is white."), confirm);
    expect(view.outcome).toEqual({ failure: "editPending" });
    await reader.pending(view);
    await reader.open(view, saved.id);
    expect(view.editor).toMatchObject({ stage: "review", content: "Our colour is grey." });
    await end(editor => editor.choose("REJECT"), confirm);
    expect(view.outcome).toEqual({ done: "REJECT" });
    await start();
    await end(editor => editor.previous());
    expect(view.editor).toMatchObject({ stage: "confirm", action: "RESTORE", content: "Our colour is red." });
    await end(confirm);
    expect(view.editor).toMatchObject({ stage: "pending", content: "Our colour is red." });
    expect(await read(saved.id)).toMatchObject({ status: "APPROVED", content: "Our colour is blue." });
  });

  describe("what a client may show", () => {
    const ask = (query: object = {}, actor = { tenantId: own.tenantId, userId }) =>
      runWithTenant(own.tenantId, () => options.memoryOptions(actor, { companyId: own.companyId, ...query }));
    const off = { read: false, review: false, edit: false, capture: false, recovery: false, asks: [] };

    it("says for each switch what it opens, and nothing while all are off", async () => {
      expect(await ask()).toEqual({ version: "memory-options.v1", companyId: own.companyId, read: true, review: true, edit: true, capture: true, roles: false, recovery: true, asks: [] });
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
